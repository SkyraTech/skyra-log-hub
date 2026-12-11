import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, Logger, Optional } from '@nestjs/common';
import pg from 'pg';
import { ParquetPathSafetyService } from '../infrastructure/filesystem/parquet-path-safety.service.js';
import { QueryConfigService } from '../../../config/query-config.service.js';
import { QueryAuditService } from '../../audit/query-audit.service.js';
import { PrismaService } from '../../../metadata/prisma.service.js';
import type { TrustedArchiveSegmentDescriptor } from '../../archive-discovery/domain/archive-segment-descriptor.model.js';
import {
  SegmentMutexAcquisitionError,
  type CompactionClaim,
  type LockHandle,
  type SegmentMutexGateRecord,
  type SegmentMutexLockRecord,
} from '../domain/compaction.types.js';

const { Client } = pg;

export function readOnlyDatabaseUrl(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    url.searchParams.set('options', '-c default_transaction_read_only=on');
    return url.href;
  } catch {
    return databaseUrl;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

class MutexHeartbeatController {
  private active = true;
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    private readonly renewFn: () => Promise<boolean>,
    private readonly intervalMs: number,
  ) {
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (!this.active) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (!this.active) return;
    this.inFlight = (async () => {
      try {
        const keepGoing = await this.renewFn();
        if (!keepGoing) {
          this.active = false;
        }
      } catch {
        // fail closed on heartbeat renewal error by stopping further renewals
        this.active = false;
      }
    })();

    try {
      await this.inFlight;
    } finally {
      this.inFlight = undefined;
      if (this.active) {
        this.scheduleNext();
      }
    }
  }

  public async stop(): Promise<void> {
    this.active = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // ignore during stop
      }
      this.inFlight = undefined;
    }
  }
}

@Injectable()
export class CompactionLockCoordinatorService {
  private static readonly activeInProcessLockIds = new Set<string>();
  private readonly logger = new Logger(CompactionLockCoordinatorService.name);
  private readonly workerId: string;
  private readonly hostname: string;
  private readonly inProcessLockQueues = new Map<string, Promise<void>>();
  private readonly heldMutexesAls = new AsyncLocalStorage<Set<string>>();

  constructor(
    private readonly pathSafety: ParquetPathSafetyService,
    private readonly config: QueryConfigService,
    private readonly audit: QueryAuditService,
    @Optional() private readonly prisma?: PrismaService,
  ) {
    this.workerId = `compactor-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    this.hostname = os.hostname();
  }

  public getWorkerId(): string {
    return this.workerId;
  }

  public getInProcessQueueCount(): number {
    return this.inProcessLockQueues.size;
  }

  public static isLockIdActiveInProcess(lockId: string): boolean {
    return CompactionLockCoordinatorService.activeInProcessLockIds.has(lockId);
  }

  public isDatabaseCoordinated(): boolean {
    const url = this.config.databaseUrl;
    if (!url || url.includes('REPLACE_ME')) return false;
    if (
      this.config.nodeEnv === 'test' &&
      process.env.SKYRA_ISOLATED_TEST_ENV !== 'true' &&
      !this.prisma
    ) {
      return false;
    }
    return url.startsWith('postgresql://') || url.startsWith('postgres://');
  }

  public buildSegmentKey(descriptor: TrustedArchiveSegmentDescriptor): string {
    return `${descriptor.tenantId}:${descriptor.projectId}:${descriptor.environment}:${descriptor.serviceName}:${descriptor.date}:${descriptor.segmentFilename}`;
  }

  public buildKeyHash(segmentKey: string): string {
    return crypto.createHash('sha256').update(segmentKey).digest('hex');
  }

  /**
   * Atomically creates a file only if it does not already exist, ensuring the
   * complete payload is written and synced BEFORE the file becomes visible.
   */
  private atomicCreateExclusiveFile(targetPath: string, content: string): 'CREATED' | 'EEXIST' {
    const tmpPath = `${targetPath}.init-${process.pid}-${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    try {
      fs.linkSync(tmpPath, targetPath);
      return 'CREATED';
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return 'EEXIST';
      }
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
        // Fallback when hard-linking is unsupported on the filesystem
        try {
          const directFd = fs.openSync(targetPath, 'wx', 0o600);
          try {
            fs.writeFileSync(directFd, content, 'utf8');
            fs.fsyncSync(directFd);
          } finally {
            fs.closeSync(directFd);
          }
          return 'CREATED';
        } catch (directErr: unknown) {
          if ((directErr as NodeJS.ErrnoException).code === 'EEXIST') {
            return 'EEXIST';
          }
          throw directErr;
        }
      }
      throw err;
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup error
      }
    }
  }

  /**
   * Short-lived serialization gate around stale recovery and ownership-verified
   * lock unlinking so two contenders cannot delete each other's newly acquired locks.
   */
  private async withLockGate<T>(lockFilePath: string, fn: () => Promise<T> | T): Promise<T | null> {
    const gatePath = `${lockFilePath}.gate`;
    const gateId = crypto.randomUUID();
    const maxGateWaitMs = 500;
    const start = Date.now();
    let acquired = false;

    while (Date.now() - start <= maxGateWaitMs) {
      const payload: SegmentMutexGateRecord = {
        gateId,
        pid: process.pid,
        hostname: this.hostname,
        createdAt: Date.now(),
      };
      if (this.atomicCreateExclusiveFile(gatePath, JSON.stringify(payload)) === 'CREATED') {
        acquired = true;
        break;
      }

      // Check if an existing gate was abandoned by a crashed owner
      try {
        if (fs.existsSync(gatePath)) {
          const raw = fs.readFileSync(gatePath, 'utf8');
          const gate = JSON.parse(raw) as SegmentMutexGateRecord;
          const gateDeadSameHost =
            gate.hostname === this.hostname &&
            gate.pid !== process.pid &&
            !isProcessAlive(gate.pid);
          const gateAbandoned = Date.now() - gate.createdAt > 15_000;
          if (gateDeadSameHost || gateAbandoned) {
            // Re-verify before unlinking
            const raw2 = fs.readFileSync(gatePath, 'utf8');
            const gate2 = JSON.parse(raw2) as SegmentMutexGateRecord;
            if (gate2.gateId === gate.gateId) {
              fs.unlinkSync(gatePath);
              continue;
            }
          }
        }
      } catch {
        // ignore transient read/unlink race on gate
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    if (!acquired) return null;

    try {
      return await fn();
    } finally {
      try {
        if (fs.existsSync(gatePath)) {
          const raw = fs.readFileSync(gatePath, 'utf8');
          const parsed = JSON.parse(raw) as SegmentMutexGateRecord;
          if (parsed.gateId === gateId) {
            fs.unlinkSync(gatePath);
          }
        }
      } catch {
        // ignore gate cleanup error
      }
    }
  }

  /**
   * Verifies whether an existing .coord.lock is genuinely dead/recoverable or still
   * owned by a live healthy worker. Never evicts solely on fixed short age (e.g. 5s).
   */
  private async evaluateLockRecoverability(
    lockFilePath: string,
  ): Promise<{ recoverable: boolean; reason: string; existing?: SegmentMutexLockRecord }> {
    let raw: string;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(lockFilePath);
      raw = fs.readFileSync(lockFilePath, 'utf8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { recoverable: false, reason: 'DISAPPEARED' };
      }
      return { recoverable: false, reason: 'STAT_READ_ERROR' };
    }

    let existing: SegmentMutexLockRecord;
    try {
      existing = JSON.parse(raw) as SegmentMutexLockRecord;
      if (!existing || typeof existing.lockId !== 'string') {
        throw new Error('Malformed lock record');
      }
    } catch {
      // Allow brief grace window in case an external tool used openSync('wx') before writing
      if (Date.now() - stat.mtimeMs > 1000) {
        return { recoverable: true, reason: 'CORRUPT_LOCK_FILE' };
      }
      return { recoverable: false, reason: 'INITIALIZING_LOCK_FILE' };
    }

    // 1. Same host checks (OS process liveness & active in-process registry)
    if (existing.hostname === this.hostname) {
      if (existing.pid === process.pid) {
        // Exact truth inside our own Node.js process
        if (CompactionLockCoordinatorService.activeInProcessLockIds.has(existing.lockId)) {
          return { recoverable: false, reason: 'ACTIVE_IN_PROCESS_OWNER', existing };
        }
        if (existing.expiresAt && Date.now() > existing.expiresAt) {
          return { recoverable: true, reason: 'ABANDONED_IN_PROCESS_LOCK', existing };
        }
        return { recoverable: false, reason: 'UNEXPIRED_SAME_PID_LOCK', existing };
      }

      // Distinct process on the same machine: OS PID liveness check
      if (!isProcessAlive(existing.pid)) {
        return { recoverable: true, reason: 'DEAD_OWNER_PID', existing };
      }
      // Live OS process on this host is protected even during long operations / suspension / event-loop delays
      return { recoverable: false, reason: 'LIVE_OWNER_PID', existing };
    }

    // 2. Remote host on shared filesystem
    const nowMs = Date.now();
    const ttlMs = Math.max(1000, existing.leaseTtlMs || this.config.compactionMutexLeaseTtlMs);
    const expiredByLease = existing.expiresAt ? nowMs > existing.expiresAt : false;
    const heartbeatStale = existing.lastHeartbeatAt ? nowMs - existing.lastHeartbeatAt > ttlMs : false;
    const mtimeStale = nowMs - stat.mtimeMs > ttlMs;

    if (!expiredByLease || !heartbeatStale || !mtimeStale) {
      return { recoverable: false, reason: 'REMOTE_LEASE_ACTIVE', existing };
    }

    // Protect against local vs NFS clock skew using PostgreSQL time if coordinated
    if (this.isDatabaseCoordinated()) {
      const probeClient = new Client({
        connectionString: readOnlyDatabaseUrl(this.config.databaseUrl),
        connectionTimeoutMillis: 3000,
      });
      try {
        await probeClient.connect();
        const res = await probeClient.query<{ now_ms: string }>(
          'SELECT (EXTRACT(EPOCH FROM now()) * 1000)::bigint::text AS now_ms',
        );
        const dbNowMs = Number(res.rows[0]?.now_ms ?? 0);
        if (dbNowMs > 0 && existing.expiresAt && dbNowMs <= existing.expiresAt) {
          return { recoverable: false, reason: 'CLOCK_SKEW_PROTECTED_BY_DB_CLOCK', existing };
        }
      } catch {
        // Fail closed on DB failure when verifying remote expiry
        return { recoverable: false, reason: 'DB_CLOCK_VERIFICATION_FAILED', existing };
      } finally {
        try {
          await probeClient.end();
        } catch {
          // ignore
        }
      }
    }

    return { recoverable: true, reason: 'REMOTE_LEASE_EXPIRED', existing };
  }

  private async tryAcquireMutexFile(
    lockFilePath: string,
    keyHash: string,
    lockRecord: SegmentMutexLockRecord,
  ): Promise<boolean> {
    const serialized = JSON.stringify(lockRecord, null, 2);
    const created = this.atomicCreateExclusiveFile(lockFilePath, serialized);
    if (created === 'CREATED') {
      return true;
    }

    // Contention: check whether the existing lock is verifiably dead/expired before entering recovery gate
    const initialEval = await this.evaluateLockRecoverability(lockFilePath);
    if (!initialEval.recoverable) {
      return false;
    }

    // Serialize stale recovery + replacement under .gate
    const recovered = await this.withLockGate(lockFilePath, async () => {
      if (!fs.existsSync(lockFilePath)) {
        return this.atomicCreateExclusiveFile(lockFilePath, serialized) === 'CREATED';
      }

      const reEval = await this.evaluateLockRecoverability(lockFilePath);
      if (!reEval.recoverable) {
        return false;
      }

      // Ensure target has not already changed if it was valid JSON
      if (
        initialEval.existing &&
        reEval.existing &&
        reEval.existing.lockId !== initialEval.existing.lockId
      ) {
        return false;
      }

      fs.unlinkSync(lockFilePath);
      const replaced = this.atomicCreateExclusiveFile(lockFilePath, serialized) === 'CREATED';
      if (replaced) {
        this.audit.recordSecurityEvent({
          eventType: 'COMPACTION_STALE_MUTEX_RECOVERED',
          detail: `Recovered stale segment mutex for ${keyHash} (reason: ${reEval.reason}, oldLockId: ${reEval.existing?.lockId ?? 'corrupt'})`,
          metadata: {
            keyHash,
            reason: reEval.reason,
            oldLockId: reEval.existing?.lockId,
            newLockId: lockRecord.lockId,
          },
        });
      }
      return replaced;
    });

    return recovered === true;
  }

  private async renewMutexFile(
    lockFilePath: string,
    expectedLockId: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const renewed = await this.withLockGate(lockFilePath, async () => {
      if (!fs.existsSync(lockFilePath)) return false;
      try {
        const raw = fs.readFileSync(lockFilePath, 'utf8');
        const parsed = JSON.parse(raw) as SegmentMutexLockRecord;
        if (parsed.lockId !== expectedLockId) {
          return false;
        }
        const now = Date.now();
        const updated: SegmentMutexLockRecord = {
          ...parsed,
          lastHeartbeatAt: now,
          expiresAt: now + leaseTtlMs,
        };
        const tmpPath = `${lockFilePath}.hb-${expectedLockId}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2), 'utf8');
        fs.renameSync(tmpPath, lockFilePath);
        return true;
      } catch {
        return false;
      }
    });

    return renewed === true;
  }

  private async safeReleaseMutexFile(lockFilePath: string, expectedLockId: string): Promise<void> {
    await this.withLockGate(lockFilePath, async () => {
      try {
        if (!fs.existsSync(lockFilePath)) return;
        const raw = fs.readFileSync(lockFilePath, 'utf8');
        const parsed = JSON.parse(raw) as SegmentMutexLockRecord;
        if (parsed.lockId === expectedLockId) {
          fs.unlinkSync(lockFilePath);
        } else {
          this.logger.warn(
            `Skipped releasing mutex lock ${lockFilePath}: held by ${parsed.lockId}, expected ${expectedLockId}`,
          );
        }
      } catch {
        // never delete an unverified or unreadable lock file owned by another worker
      }
    });
  }

  /**
   * Serializes operations on a specific segment key using both an in-process
   * async lock chain and a verified cross-process filesystem atomic lock (.coord.lock).
   *
   * FAIL-CLOSED GUARANTEE:
   * - Throws SegmentMutexAcquisitionError if mutex cannot be acquired within timeout
   *   or if recursive acquisition (deadlock) is detected.
   * - NEVER executes fn() unless the mutex is strictly owned.
   */
  public async withSegmentMutex<T>(
    keyHash: string,
    fn: () => Promise<T> | T,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    const held = this.heldMutexesAls.getStore();
    if (held?.has(keyHash)) {
      this.audit.recordSecurityEvent({
        eventType: 'COMPACTION_MUTEX_CONTENTION',
        detail: `Recursive segment mutex acquisition blocked for ${keyHash}`,
        metadata: { keyHash, reason: 'DEADLOCK' },
      });
      throw new SegmentMutexAcquisitionError(
        `Recursive segment mutex acquisition detected for ${keyHash} (deadlock prevented)`,
        'DEADLOCK',
        keyHash,
      );
    }

    const maxWaitMs = Math.max(10, options?.timeoutMs ?? this.config.compactionMutexTimeoutMs);
    const leaseTtlMs = Math.max(500, this.config.compactionMutexLeaseTtlMs);
    const startTime = Date.now();

    // 1. In-process serialization queue with synchronous & leak-free cleanup
    const prevPromise = this.inProcessLockQueues.get(keyHash) ?? Promise.resolve();
    let releaseInProcess!: () => void;
    const currentPromise = new Promise<void>((resolve) => {
      releaseInProcess = resolve;
    });
    const prevChain = prevPromise.catch(() => undefined);
    const tailPromise = prevChain.then(() => currentPromise);
    this.inProcessLockQueues.set(keyHash, tailPromise);

    const cleanupTailIfCurrent = () => {
      if (this.inProcessLockQueues.get(keyHash) === tailPromise) {
        this.inProcessLockQueues.delete(keyHash);
      }
    };

    let inProcessTurnAcquired = false;
    let queueTimeoutTimer: NodeJS.Timeout | undefined;
    try {
      const raceResult = await Promise.race([
        prevChain.then(() => 'TURN' as const),
        new Promise<'TIMEOUT'>((resolve) => {
          queueTimeoutTimer = setTimeout(() => resolve('TIMEOUT'), maxWaitMs);
          queueTimeoutTimer.unref();
        }),
      ]);
      inProcessTurnAcquired = raceResult === 'TURN';
    } finally {
      if (queueTimeoutTimer) clearTimeout(queueTimeoutTimer);
    }

    if (!inProcessTurnAcquired) {
      // Pass turn baton downstream immediately; clean map once predecessor chain settles
      void tailPromise.then(cleanupTailIfCurrent);
      releaseInProcess();
      this.audit.recordSecurityEvent({
        eventType: 'COMPACTION_MUTEX_CONTENTION',
        detail: `Timed out waiting for in-process segment mutex queue for ${keyHash} after ${maxWaitMs}ms`,
        metadata: { keyHash, reason: 'IN_PROCESS_TIMEOUT', timeoutMs: maxWaitMs },
      });
      throw new SegmentMutexAcquisitionError(
        `Failed to acquire segment mutex within ${maxWaitMs}ms (in-process queue contention)`,
        'TIMEOUT',
        keyHash,
      );
    }

    // 2. Cross-process verified atomic filesystem lock (.coord.lock)
    const lockId = crypto.randomUUID();
    const claimsDir = this.pathSafety.getClaimsDirectory();
    let lockFilePath: string;
    let acquiredFileLock = false;

    try {
      this.pathSafety.ensureDirectoryExists(claimsDir);
      lockFilePath = path.join(claimsDir, `${keyHash}.coord.lock`);

      while (true) {
        const now = Date.now();
        const lockRecord: SegmentMutexLockRecord = {
          lockId,
          pid: process.pid,
          hostname: this.hostname,
          workerId: this.workerId,
          acquiredAt: now,
          lastHeartbeatAt: now,
          leaseTtlMs,
          expiresAt: now + leaseTtlMs,
        };

        if (await this.tryAcquireMutexFile(lockFilePath, keyHash, lockRecord)) {
          acquiredFileLock = true;
          break;
        }

        if (Date.now() - startTime >= maxWaitMs) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } catch (fsErr: unknown) {
      cleanupTailIfCurrent();
      releaseInProcess();
      const msg = fsErr instanceof Error ? fsErr.message : String(fsErr);
      this.audit.recordSecurityEvent({
        eventType: 'COMPACTION_MUTEX_CONTENTION',
        detail: `Filesystem error acquiring segment mutex for ${keyHash}: ${msg}`,
        metadata: { keyHash, reason: 'FILESYSTEM_ERROR' },
      });
      throw new SegmentMutexAcquisitionError(
        `Failed to acquire segment mutex for ${keyHash}: ${msg}`,
        'FILESYSTEM_ERROR',
        keyHash,
      );
    }

    if (!acquiredFileLock) {
      cleanupTailIfCurrent();
      releaseInProcess();
      this.audit.recordSecurityEvent({
        eventType: 'COMPACTION_MUTEX_CONTENTION',
        detail: `Timed out waiting for segment mutex file ${keyHash} after ${maxWaitMs}ms`,
        metadata: { keyHash, reason: 'TIMEOUT', timeoutMs: maxWaitMs },
      });
      throw new SegmentMutexAcquisitionError(
        `Failed to acquire segment mutex for ${keyHash} within ${maxWaitMs}ms`,
        'TIMEOUT',
        keyHash,
      );
    }

    // 3. Mutex strictly owned: register live in-process ID & run active heartbeat
    CompactionLockCoordinatorService.activeInProcessLockIds.add(lockId);
    const heartbeatInterval = Math.max(100, Math.floor(leaseTtlMs / 3));
    const mutexHeartbeat = new MutexHeartbeatController(
      () => this.renewMutexFile(lockFilePath, lockId, leaseTtlMs),
      heartbeatInterval,
    );

    try {
      const nextHeld = new Set(held);
      nextHeld.add(keyHash);
      return await this.heldMutexesAls.run(nextHeld, () => fn());
    } finally {
      await mutexHeartbeat.stop();
      CompactionLockCoordinatorService.activeInProcessLockIds.delete(lockId);
      await this.safeReleaseMutexFile(lockFilePath, lockId);
      cleanupTailIfCurrent();
      releaseInProcess();
    }
  }

  /**
   * Attempts to claim a segment for compaction with dual-layer coordination:
   * 1. Authoritative Dedicated PostgreSQL Advisory Lock acquired FIRST (fail-closed).
   * 2. Atomic filesystem claim inspection and mutation under strict segment mutex.
   *
   * Returns a LockHandle if claimed successfully, or null if contention or coordination error occurs.
   */
  public async claimSegment(
    descriptor: TrustedArchiveSegmentDescriptor,
    correlationId?: string,
  ): Promise<LockHandle | null> {
    const segmentKey = this.buildSegmentKey(descriptor);
    const keyHash = this.buildKeyHash(segmentKey);
    const claimsDir = this.pathSafety.getClaimsDirectory();
    this.pathSafety.ensureDirectoryExists(claimsDir);
    const claimFilePath = path.join(claimsDir, `${keyHash}.claim.json`);
    const ttlMs = this.config.compactionLockTtlMs;

    const claimId = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const topology = this.isDatabaseCoordinated()
      ? 'DISTRIBUTED_POSTGRES_COORDINATED'
      : 'STANDALONE_FILESYSTEM';

    // 1. Dedicated-session PostgreSQL advisory lock ACQUIRED FIRST in distributed mode
    let dbClient: pg.Client | undefined;
    let hashInt64: bigint | undefined;

    if (this.isDatabaseCoordinated()) {
      hashInt64 = BigInt('0x' + keyHash.slice(0, 15));
      const client = new Client({
        connectionString: readOnlyDatabaseUrl(this.config.databaseUrl),
        connectionTimeoutMillis: 5000,
      });

      try {
        await client.connect();
        const res = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1) AS acquired',
          [hashInt64.toString()],
        );
        const acquiredDb = res.rows[0]?.acquired === true;

        if (!acquiredDb) {
          // Contention in PostgreSQL: another node owns the advisory lock for this segment
          try {
            await client.end();
          } catch {
            // ignore
          }
          return null;
        }

        dbClient = client;
      } catch (dbErr: unknown) {
        // MANDATORY FAIL-CLOSED: If DB coordination is configured and fails,
        // we must never fall back to unsafe multi-instance filesystem claims.
        try {
          await client.end();
        } catch {
          // ignore
        }
        const msg = dbErr instanceof Error ? dbErr.message : String(dbErr);
        this.logger.error(`PostgreSQL advisory lock coordination failed (failing closed): ${msg}`);
        this.audit.recordSecurityEvent({
          eventType: 'COMPACTION_LOCK_COORDINATION_FAILED',
          tenantId: descriptor.tenantId,
          projects: [descriptor.projectId],
          correlationId,
          detail: `Database coordination failed for ${descriptor.segmentFilename}: ${msg}`,
        });
        return null;
      }
    }

    // 2. Under segment mutex, inspect and mutate the filesystem claim (fail closed on mutex failure)
    let handle: LockHandle | null = null;
    try {
      handle = await this.withSegmentMutex(keyHash, async () => {
        const generation = 1;

        const initialClaimData: CompactionClaim = {
          claimId,
          generation,
          workerId: this.workerId,
          tenantId: descriptor.tenantId,
          projectId: descriptor.projectId,
          environment: descriptor.environment,
          serviceName: descriptor.serviceName,
          date: descriptor.date,
          segmentFilename: descriptor.segmentFilename,
          sha256Checksum: descriptor.sha256Checksum,
          claimedAt: now.toISOString(),
          lastHeartbeatAt: now.toISOString(),
          expiresAt: expiresAt.toISOString(),
          leaseTtlMs: ttlMs,
          status: 'ACTIVE',
          topology,
        };

        if (!fs.existsSync(claimFilePath)) {
          // Claim does not exist: create brand-new claim at generation 1
          const tmpPath = `${claimFilePath}.new-${claimId}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify(initialClaimData, null, 2), 'utf8');
          fs.renameSync(tmpPath, claimFilePath);

          this.audit.recordSecurityEvent({
            eventType: 'COMPACTION_SEGMENT_CLAIMED',
            tenantId: descriptor.tenantId,
            projects: [descriptor.projectId],
            correlationId,
            detail: `Segment ${descriptor.segmentFilename} claimed by worker ${this.workerId} (claimId: ${claimId}, gen: 1, topology: ${topology})`,
            metadata: {
              claimId,
              generation: 1,
              workerId: this.workerId,
              segmentFilename: descriptor.segmentFilename,
              topology,
            },
          });

          return {
            claimId,
            generation: 1,
            segmentKey,
            claimFilePath,
            leaseTtlMs: ttlMs,
            hashInt64,
            dbClient,
          };
        }

        // Claim file exists: inspect whether it is genuinely expired
        try {
          const raw = fs.readFileSync(claimFilePath, 'utf8');
          const existing = JSON.parse(raw) as CompactionClaim;
          const nowMs = Date.now();
          const existingExpiryMs = existing.expiresAt ? new Date(existing.expiresAt).getTime() : 0;

          if (existingExpiryMs > nowMs) {
            // Active lease held by another live worker
            return null;
          }

          // Claim is expired: take over with incremented generation
          const nextGen = (existing.generation ?? 1) + 1;
          const takeoverClaim: CompactionClaim = {
            ...initialClaimData,
            generation: nextGen,
          };

          const tmpPath = `${claimFilePath}.takeover-${claimId}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify(takeoverClaim, null, 2), 'utf8');
          fs.renameSync(tmpPath, claimFilePath);

          this.audit.recordSecurityEvent({
            eventType: 'COMPACTION_STALE_CLAIM_RECOVERED',
            tenantId: existing.tenantId,
            projects: [existing.projectId],
            correlationId,
            detail: `Recovered expired claim for ${segmentKey} previously held by ${existing.workerId} (gen: ${nextGen})`,
          });

          this.audit.recordSecurityEvent({
            eventType: 'COMPACTION_SEGMENT_CLAIMED',
            tenantId: descriptor.tenantId,
            projects: [descriptor.projectId],
            correlationId,
            detail: `Segment ${descriptor.segmentFilename} claimed by worker ${this.workerId} (claimId: ${claimId}, gen: ${nextGen}, topology: ${topology})`,
            metadata: {
              claimId,
              generation: nextGen,
              workerId: this.workerId,
              segmentFilename: descriptor.segmentFilename,
              topology,
            },
          });

          return {
            claimId,
            generation: nextGen,
            segmentKey,
            claimFilePath,
            leaseTtlMs: ttlMs,
            hashInt64,
            dbClient,
          };
        } catch {
          // Corrupted claim file: take over at generation 1
          const tmpPath = `${claimFilePath}.corrupt-recov-${claimId}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify(initialClaimData, null, 2), 'utf8');
          fs.renameSync(tmpPath, claimFilePath);
          return {
            claimId,
            generation: 1,
            segmentKey,
            claimFilePath,
            leaseTtlMs: ttlMs,
            hashInt64,
            dbClient,
          };
        }
      });
    } catch (err: unknown) {
      if (err instanceof SegmentMutexAcquisitionError) {
        this.logger.warn(`Failed closed in claimSegment due to mutex contention: ${err.message}`);
        handle = null;
      } else {
        if (dbClient && hashInt64 !== undefined) {
          try {
            await dbClient.query('SELECT pg_advisory_unlock($1)', [hashInt64.toString()]);
            await dbClient.end();
          } catch {
            // ignore
          }
        }
        throw err;
      }
    }

    if (!handle && dbClient && hashInt64 !== undefined) {
      // Clean up PostgreSQL advisory lock if claim file was active or mutex failed
      try {
        await dbClient.query('SELECT pg_advisory_unlock($1)', [hashInt64.toString()]);
        await dbClient.end();
      } catch {
        // ignore
      }
    }

    return handle;
  }

  /**
   * Heartbeat renewal: extends the lease for an active worker.
   * Fails closed (returns false) if ownership has been superseded, DB session lost,
   * or segment mutex cannot be acquired.
   */
  public async renewLease(handle: LockHandle, extensionMs?: number): Promise<boolean> {
    if (handle.released) return false;

    // 1. Verify DB connection liveness FIRST if coordinated
    if (handle.dbClient) {
      try {
        await handle.dbClient.query('SELECT 1');
      } catch {
        this.logger.error(`Database session connection lost during lease renewal for ${handle.segmentKey}`);
        return false;
      }
    }

    if (handle.released) return false;

    // 2. Perform check and update under strict segment mutex
    const keyHash = this.buildKeyHash(handle.segmentKey);
    try {
      return await this.withSegmentMutex(keyHash, async () => {
        if (handle.released) return false;
        if (!fs.existsSync(handle.claimFilePath)) return false;

        try {
          const raw = fs.readFileSync(handle.claimFilePath, 'utf8');
          const claim = JSON.parse(raw) as CompactionClaim;

          // Fencing check: claim must strictly match this worker's claimId and generation
          if (claim.claimId !== handle.claimId || claim.generation !== handle.generation) {
            this.logger.warn(
              `Heartbeat rejected for ${handle.segmentKey}: claim owned by generation ${claim.generation} (expected ${handle.generation})`,
            );
            return false;
          }

          // Cannot renew an already expired claim
          if (new Date(claim.expiresAt).getTime() <= Date.now()) {
            this.logger.warn(
              `Heartbeat rejected for ${handle.segmentKey}: claim expired before renewal could be committed`,
            );
            return false;
          }

          const ext = extensionMs ?? handle.leaseTtlMs;
          const now = Date.now();
          const updatedClaim: CompactionClaim = {
            ...claim,
            lastHeartbeatAt: new Date(now).toISOString(),
            expiresAt: new Date(now + ext).toISOString(),
          };

          const tmpPath = `${handle.claimFilePath}.renew-${handle.claimId}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify(updatedClaim, null, 2), 'utf8');
          fs.renameSync(tmpPath, handle.claimFilePath);
          return true;
        } catch (err: unknown) {
          this.logger.warn(`Failed to renew lease for ${handle.segmentKey}: ${String(err)}`);
          return false;
        }
      });
    } catch (err: unknown) {
      if (err instanceof SegmentMutexAcquisitionError) {
        this.logger.warn(`Heartbeat renewal failed closed for ${handle.segmentKey}: ${err.message}`);
        return false;
      }
      throw err;
    }
  }

  /**
   * Pre-publication fencing verification: confirms this handle still strictly owns the lease.
   */
  public async verifyOwnership(handle: LockHandle): Promise<boolean> {
    if (handle.released) return false;

    // 1. PostgreSQL session check if attached
    if (handle.dbClient) {
      try {
        await handle.dbClient.query('SELECT 1');
      } catch {
        return false;
      }
    }

    if (handle.released) return false;
    if (!fs.existsSync(handle.claimFilePath)) return false;

    const keyHash = this.buildKeyHash(handle.segmentKey);
    try {
      return await this.withSegmentMutex(keyHash, async () => {
        if (handle.released) return false;
        if (!fs.existsSync(handle.claimFilePath)) return false;

        try {
          const raw = fs.readFileSync(handle.claimFilePath, 'utf8');
          const claim = JSON.parse(raw) as CompactionClaim;

          if (claim.claimId !== handle.claimId || claim.generation !== handle.generation) {
            return false;
          }

          if (new Date(claim.expiresAt).getTime() <= Date.now()) {
            return false;
          }

          return true;
        } catch {
          return false;
        }
      });
    } catch (err: unknown) {
      if (err instanceof SegmentMutexAcquisitionError) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Executes a publication function within an enforceable fencing boundary.
   * Guarantees that an old worker cannot overwrite or supersede a newer worker's artifact.
   */
  public async executeFencedPublication<T>(
    handle: LockHandle,
    publishFn: () => Promise<T> | T,
  ): Promise<T> {
    if (handle.released) {
      throw new Error(`Publication fenced: handle already released for ${handle.segmentKey}`);
    }

    if (handle.dbClient) {
      try {
        await handle.dbClient.query('SELECT 1');
      } catch (err: unknown) {
        this.audit.recordSecurityEvent({
          eventType: 'COMPACTION_PUBLICATION_FENCED',
          detail: `Publication fenced: DB session lost for ${handle.segmentKey}: ${String(err)}`,
        });
        throw new Error(`Publication fenced: DB session lost for ${handle.segmentKey}`);
      }
    }

    const keyHash = this.buildKeyHash(handle.segmentKey);
    try {
      return await this.withSegmentMutex(keyHash, async () => {
        if (handle.released) {
          throw new Error(`Publication fenced: handle released for ${handle.segmentKey}`);
        }
        if (!fs.existsSync(handle.claimFilePath)) {
          this.audit.recordSecurityEvent({
            eventType: 'COMPACTION_PUBLICATION_FENCED',
            detail: `Publication fenced: claim file missing for ${handle.segmentKey}`,
          });
          throw new Error(`Publication fenced: claim file missing for ${handle.segmentKey}`);
        }

        const raw = fs.readFileSync(handle.claimFilePath, 'utf8');
        const claim = JSON.parse(raw) as CompactionClaim;

        if (claim.claimId !== handle.claimId || claim.generation !== handle.generation) {
          this.audit.recordSecurityEvent({
            eventType: 'COMPACTION_PUBLICATION_FENCED',
            detail: `Publication fenced: claim overtaken for ${handle.segmentKey} (active gen: ${claim.generation}, handle gen: ${handle.generation})`,
          });
          throw new Error(`Publication fenced: lease overtaken by generation ${claim.generation}`);
        }

        if (new Date(claim.expiresAt).getTime() <= Date.now()) {
          this.audit.recordSecurityEvent({
            eventType: 'COMPACTION_PUBLICATION_FENCED',
            detail: `Publication fenced: lease expired for ${handle.segmentKey}`,
          });
          throw new Error(`Publication fenced: lease expired for ${handle.segmentKey}`);
        }

        // Execute atomic publication
        const result = await publishFn();

        // Mark claim status as COMPLETED
        const completedClaim: CompactionClaim = {
          ...claim,
          status: 'COMPLETED',
        };
        const tmpPath = `${handle.claimFilePath}.completed-${handle.claimId}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(completedClaim, null, 2), 'utf8');
        fs.renameSync(tmpPath, handle.claimFilePath);

        this.audit.recordSecurityEvent({
          eventType: 'COMPACTION_SEGMENT_PUBLISHED',
          tenantId: claim.tenantId,
          projects: [claim.projectId],
          detail: `Authoritative Parquet published for ${claim.segmentFilename} by worker ${claim.workerId} (gen: ${claim.generation})`,
        });

        return result;
      });
    } catch (err: unknown) {
      if (err instanceof SegmentMutexAcquisitionError) {
        this.audit.recordSecurityEvent({
          eventType: 'COMPACTION_PUBLICATION_FENCED',
          detail: `Publication fenced: failed to acquire segment mutex for ${handle.segmentKey}: ${err.message}`,
        });
      }
      throw err;
    }
  }

  /**
   * Safely releases a claim handle.
   * Guarantees that a stale worker cannot delete a newer worker's replacement claim file,
   * and guarantees dedicated PostgreSQL session cleanup even if mutex fails.
   */
  public async releaseClaim(handle: LockHandle): Promise<void> {
    handle.released = true;
    const keyHash = this.buildKeyHash(handle.segmentKey);

    try {
      // 1. Release file claim safely verifying ownership under mutex
      await this.safeReleaseOwnClaimFile(
        handle.claimFilePath,
        keyHash,
        handle.claimId,
        handle.generation,
      );
    } finally {
      // 2. Always release dedicated PostgreSQL session advisory lock & close client
      if (handle.dbClient && handle.hashInt64 !== undefined) {
        try {
          await handle.dbClient.query('SELECT pg_advisory_unlock($1)', [handle.hashInt64.toString()]);
        } catch (err: unknown) {
          this.logger.debug(`Failed to release pg advisory lock: ${String(err)}`);
        } finally {
          try {
            await handle.dbClient.end();
          } catch {
            // ignore
          }
          handle.dbClient = undefined;
        }
      }
    }
  }

  /**
   * Recovers stale claims whose expiresAt has elapsed.
   * Safe against races: acquires PG advisory lock first in distributed mode,
   * verifies expiration under segment mutex, and NEVER deletes an active or replacement claim.
   */
  public async recoverStaleClaims(): Promise<number> {
    let recoveredCount = 0;
    try {
      const claimsDir = this.pathSafety.getClaimsDirectory();
      if (!fs.existsSync(claimsDir)) return 0;
      const files = fs.readdirSync(claimsDir).filter((f) => f.endsWith('.claim.json'));

      for (const file of files) {
        const fullPath = path.join(claimsDir, file);
        const keyHash = file.replace(/\.claim\.json$/, '');

        // When database coordination is enabled, acquire PG advisory lock FIRST
        // (same lock ordering as claimSegment) so we never unlink a claim owned by
        // a live remote worker experiencing clock skew or pause.
        let probeClient: pg.Client | undefined;
        let hashInt64: bigint | undefined;

        if (this.isDatabaseCoordinated()) {
          hashInt64 = BigInt('0x' + keyHash.slice(0, 15));
          const client = new Client({
            connectionString: readOnlyDatabaseUrl(this.config.databaseUrl),
            connectionTimeoutMillis: 3000,
          });
          try {
            await client.connect();
            const res = await client.query<{ acquired: boolean }>(
              'SELECT pg_try_advisory_lock($1) AS acquired',
              [hashInt64.toString()],
            );
            if (res.rows[0]?.acquired !== true) {
              try {
                await client.end();
              } catch {
                // ignore
              }
              this.audit.recordSecurityEvent({
                eventType: 'COMPACTION_STALE_RECOVERY_SKIPPED',
                detail: `Skipped stale claim recovery for ${keyHash}: active PostgreSQL advisory lock held by live node`,
              });
              continue;
            }
            probeClient = client;
          } catch (dbErr: unknown) {
            try {
              await client.end();
            } catch {
              // ignore
            }
            this.logger.warn(
              `Skipped stale claim recovery for ${keyHash}: DB coordination unavailable (${String(dbErr)})`,
            );
            continue;
          }
        }

        try {
          await this.withSegmentMutex(keyHash, async () => {
            if (!fs.existsSync(fullPath)) return;
            try {
              const raw = fs.readFileSync(fullPath, 'utf8');
              const data = JSON.parse(raw) as CompactionClaim;
              if (data.expiresAt && Date.now() > new Date(data.expiresAt).getTime()) {
                fs.unlinkSync(fullPath);
                recoveredCount++;
                this.audit.recordSecurityEvent({
                  eventType: 'COMPACTION_STALE_CLAIM_RECOVERED',
                  tenantId: data.tenantId,
                  projects: [data.projectId],
                  detail: `Recovered expired claim for ${data.segmentFilename} from worker ${data.workerId} (gen: ${data.generation})`,
                });
              }
            } catch {
              // Corrupted claim file
              try {
                if (fs.existsSync(fullPath)) {
                  fs.unlinkSync(fullPath);
                  recoveredCount++;
                }
              } catch {
                // ignore
              }
            }
          });
        } catch (err: unknown) {
          if (err instanceof SegmentMutexAcquisitionError) {
            this.audit.recordSecurityEvent({
              eventType: 'COMPACTION_STALE_RECOVERY_SKIPPED',
              detail: `Skipped stale claim recovery for ${keyHash}: mutex contention (${err.message})`,
            });
          } else {
            throw err;
          }
        } finally {
          if (probeClient && hashInt64 !== undefined) {
            try {
              await probeClient.query('SELECT pg_advisory_unlock($1)', [hashInt64.toString()]);
            } catch {
              // ignore
            }
            try {
              await probeClient.end();
            } catch {
              // ignore
            }
          }
        }
      }
    } catch (err: unknown) {
      this.logger.warn(`Failed scanning claims directory: ${String(err)}`);
    }
    return recoveredCount;
  }

  private async safeReleaseOwnClaimFile(
    claimFilePath: string,
    keyHash: string,
    expectedClaimId: string,
    expectedGeneration: number,
  ): Promise<void> {
    try {
      await this.withSegmentMutex(keyHash, async () => {
        try {
          if (!fs.existsSync(claimFilePath)) return;
          const raw = fs.readFileSync(claimFilePath, 'utf8');
          const parsed = JSON.parse(raw) as CompactionClaim;

          if (parsed.claimId === expectedClaimId && parsed.generation === expectedGeneration) {
            fs.unlinkSync(claimFilePath);
          } else {
            this.logger.warn(
              `Stale release skipped for ${claimFilePath}: owned by claim ${parsed.claimId} (gen ${parsed.generation}), expected ${expectedClaimId} (gen ${expectedGeneration})`,
            );
            this.audit.recordSecurityEvent({
              eventType: 'COMPACTION_STALE_RELEASE_IGNORED',
              tenantId: parsed.tenantId,
              projects: [parsed.projectId],
              detail: `Ignored stale release attempt by worker for claim ${expectedClaimId}`,
            });
          }
        } catch {
          // ignore unreadable/missing file
        }
      });
    } catch (err: unknown) {
      if (err instanceof SegmentMutexAcquisitionError) {
        this.logger.warn(
          `Safe claim release aborted fail-closed for ${claimFilePath}: ${err.message}`,
        );
      } else {
        throw err;
      }
    }
  }
}
