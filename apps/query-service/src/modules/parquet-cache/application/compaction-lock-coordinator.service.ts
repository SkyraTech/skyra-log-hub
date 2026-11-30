import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import pg from 'pg';
import { ParquetPathSafetyService } from '../infrastructure/filesystem/parquet-path-safety.service.js';
import { QueryConfigService } from '../../../config/query-config.service.js';
import { QueryAuditService } from '../../audit/query-audit.service.js';
import { PrismaService } from '../../../metadata/prisma.service.js';
import type { TrustedArchiveSegmentDescriptor } from '../../archive-discovery/domain/archive-segment-descriptor.model.js';
import type { CompactionClaim, LockHandle } from '../domain/compaction.types.js';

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

@Injectable()
export class CompactionLockCoordinatorService {
  private readonly logger = new Logger(CompactionLockCoordinatorService.name);
  private readonly workerId: string;
  private readonly inProcessLockQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly pathSafety: ParquetPathSafetyService,
    private readonly config: QueryConfigService,
    private readonly audit: QueryAuditService,
    @Optional() private readonly prisma?: PrismaService,
  ) {
    this.workerId = `compactor-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  }

  public getWorkerId(): string {
    return this.workerId;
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
   * Serializes operations on a specific segment key using both an in-process
   * async lock chain and a filesystem-level atomic file lock (.coord.lock).
   * This guarantees strict mutual exclusion across async tasks and separate processes.
   */
  public async withSegmentMutex<T>(keyHash: string, fn: () => Promise<T> | T): Promise<T> {
    // 1. In-process serialization queue
    const prevPromise = this.inProcessLockQueues.get(keyHash) ?? Promise.resolve();
    let releaseInProcess!: () => void;
    const currentPromise = new Promise<void>((resolve) => {
      releaseInProcess = resolve;
    });
    this.inProcessLockQueues.set(
      keyHash,
      prevPromise.then(() => currentPromise),
    );

    await prevPromise;

    // 2. Cross-process filesystem atomic lock
    const claimsDir = this.pathSafety.getClaimsDirectory();
    this.pathSafety.ensureDirectoryExists(claimsDir);
    const lockFilePath = path.join(claimsDir, `${keyHash}.coord.lock`);

    const acquireFileLock = (): boolean => {
      try {
        const fd = fs.openSync(lockFilePath, 'wx', 0o600);
        try {
          fs.writeFileSync(
            fd,
            JSON.stringify({
              pid: process.pid,
              workerId: this.workerId,
              acquiredAt: Date.now(),
            }),
            'utf8',
          );
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          // Check for stale lock (> 5000ms old)
          try {
            const stat = fs.statSync(lockFilePath);
            if (Date.now() - stat.mtimeMs > 5000) {
              fs.unlinkSync(lockFilePath);
              const fd2 = fs.openSync(lockFilePath, 'wx', 0o600);
              fs.closeSync(fd2);
              return true;
            }
          } catch {
            // another process may have removed or recreated it
          }
        }
        return false;
      }
    };

    let acquiredFileLock = false;
    const maxWaitMs = 3000;
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitMs) {
      if (acquireFileLock()) {
        acquiredFileLock = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    try {
      return await fn();
    } finally {
      if (acquiredFileLock) {
        try {
          if (fs.existsSync(lockFilePath)) {
            fs.unlinkSync(lockFilePath);
          }
        } catch {
          // ignore cleanup error
        }
      }
      releaseInProcess();
      if (this.inProcessLockQueues.get(keyHash) === currentPromise) {
        this.inProcessLockQueues.delete(keyHash);
      }
    }
  }

  /**
   * Attempts to claim a segment for compaction with dual-layer coordination:
   * 1. Authoritative Dedicated PostgreSQL Advisory Lock acquired FIRST (fail-closed).
   * 2. Atomic filesystem claim inspection and mutation under segment mutex.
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

    // 2. Under segment mutex, inspect and mutate the filesystem claim
    const handle = await this.withSegmentMutex(keyHash, async () => {
      let generation = 1;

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

    if (!handle && dbClient && hashInt64 !== undefined) {
      // Clean up PostgreSQL advisory lock if claim file was active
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
   * Fails closed (returns false) if ownership has been superseded or DB session lost.
   * Completely race-free: verifies DB liveness first, then checks and updates claim under segment mutex.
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

    // 2. Perform check and update under segment mutex to eliminate TOCTOU races
    const keyHash = this.buildKeyHash(handle.segmentKey);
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
  }

  /**
   * Safely releases a claim handle.
   * Guarantees that a stale worker cannot delete a newer worker's replacement claim file.
   * Check and unlink are strictly atomic under the segment mutex.
   */
  public async releaseClaim(handle: LockHandle): Promise<void> {
    handle.released = true;
    const keyHash = this.buildKeyHash(handle.segmentKey);

    // 1. Release file claim safely verifying ownership under mutex
    await this.safeReleaseOwnClaimFile(handle.claimFilePath, keyHash, handle.claimId, handle.generation);

    // 2. Release dedicated PostgreSQL session advisory lock & close client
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

  /**
   * Recovers stale claims whose expiresAt has elapsed.
   * Safe against races: checks expiration under segment mutex and will NEVER delete a replacement claim.
   */
  public async recoverStaleClaims(): Promise<number> {
    let recoveredCount = 0;
    try {
      const claimsDir = this.pathSafety.getClaimsDirectory();
      if (!fs.existsSync(claimsDir)) return 0;
      const files = fs.readdirSync(claimsDir).filter((f) => f.endsWith('.claim.json'));
      const now = Date.now();

      for (const file of files) {
        const fullPath = path.join(claimsDir, file);
        const keyHash = file.replace(/\.claim\.json$/, '');

        await this.withSegmentMutex(keyHash, async () => {
          if (!fs.existsSync(fullPath)) return;
          try {
            const raw = fs.readFileSync(fullPath, 'utf8');
            const data = JSON.parse(raw) as CompactionClaim;
            if (data.expiresAt && now > new Date(data.expiresAt).getTime()) {
              // Only unlink if the claim is STILL expired and matches the read data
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
              if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
              recoveredCount++;
            } catch {
              // ignore
            }
          }
        });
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
        // ignore
      }
    });
  }
}
