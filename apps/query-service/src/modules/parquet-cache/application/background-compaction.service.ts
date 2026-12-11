import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { QueryConfigService } from '../../../config/query-config.service.js';
import { QueryAuditService } from '../../audit/query-audit.service.js';
import { MaterializeSegmentUseCase } from './materialize-segment.use-case.js';
import { RecoverMaterializationUseCase } from './recover-materialization.use-case.js';
import {
  CompactionLockCoordinatorService,
  isProcessAlive,
} from './compaction-lock-coordinator.service.js';
import { CompactionDiscoveryService } from './compaction-discovery.service.js';
import { ParquetPathSafetyService } from '../infrastructure/filesystem/parquet-path-safety.service.js';
import type {
  CompactionProgress,
  CompactionJobResult,
  CompactionCycleOptions,
  LockHandle,
  PersistentFailureRecord,
  PersistentFailureState,
} from '../domain/compaction.types.js';

export interface FailureTracker {
  failureCount: number;
  firstFailureTime: number;
  lastFailureTime: number;
  lastError: string;
  terminal: boolean;
}

/**
 * Manages synchronized heartbeat lease extension for an active compaction task.
 * Guarantees no overlapping asynchronous renewal callbacks and ensures that in-flight
 * renewals are fully stopped before claim release, preventing late renewals from recreating
 * released claims.
 */
export class CompactionHeartbeat {
  private active = true;
  private timeoutId?: NodeJS.Timeout;
  private inFlightRenewal?: Promise<boolean>;
  private revoked = false;

  constructor(
    private readonly lockCoordinator: CompactionLockCoordinatorService,
    private readonly handle: LockHandle,
    private readonly intervalMs: number,
    private readonly logger: Logger,
    private readonly segmentFilename: string,
    private readonly isServiceStopped: () => boolean,
  ) {
    this.scheduleNext();
  }

  public isRevoked(): boolean {
    return this.revoked;
  }

  private scheduleNext(): void {
    if (!this.active || this.revoked || this.isServiceStopped()) return;
    this.timeoutId = setTimeout(() => {
      void this.tick();
    }, this.intervalMs);
    this.timeoutId.unref();
  }

  private async tick(): Promise<void> {
    if (!this.active || this.revoked || this.isServiceStopped()) return;
    const renewalPromise = this.lockCoordinator.renewLease(this.handle);
    this.inFlightRenewal = renewalPromise;

    try {
      const renewed = await renewalPromise;
      if (!renewed) {
        this.revoked = true;
        this.logger.warn(`Heartbeat renewal failed for ${this.segmentFilename}; worker lost lease ownership.`);
      }
    } catch (err: unknown) {
      this.revoked = true;
      this.logger.warn(`Heartbeat renewal threw for ${this.segmentFilename}: ${String(err)}`);
    } finally {
      this.inFlightRenewal = undefined;
      if (this.active && !this.revoked && !this.isServiceStopped()) {
        this.scheduleNext();
      }
    }
  }

  public async stop(): Promise<void> {
    this.active = false;
    if (this.timeoutId) {
      clearTimeout(this.timeoutId);
      this.timeoutId = undefined;
    }
    if (this.inFlightRenewal) {
      try {
        await this.inFlightRenewal;
      } catch {
        // ignore during stop
      }
      this.inFlightRenewal = undefined;
    }
  }
}

@Injectable()
export class BackgroundCompactionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BackgroundCompactionService.name);
  private timer?: ReturnType<typeof setInterval>;
  private isProcessing = false;
  private stopped = false;
  private inFlightWork?: Promise<CompactionProgress | null>;
  private readonly failureStatePath: string;

  // Bounded retry tracking: maps segmentKey to failure count & timestamp
  private readonly failureTrackers = new Map<string, FailureTracker>();
  private readonly clearedFailureKeys = new Set<string>();
  private readonly stateSleepArray = new Int32Array(new SharedArrayBuffer(4));

  constructor(
    private readonly config: QueryConfigService,
    private readonly audit: QueryAuditService,
    private readonly materializeUseCase: MaterializeSegmentUseCase,
    private readonly recoverUseCase: RecoverMaterializationUseCase,
    private readonly lockCoordinator: CompactionLockCoordinatorService,
    private readonly discoveryService: CompactionDiscoveryService,
    private readonly pathSafety: ParquetPathSafetyService,
  ) {
    this.failureStatePath = path.join(
      this.pathSafety.getCacheRoot(),
      '.state',
      'compaction-failures.json',
    );
    this.loadPersistentFailures();
  }

  public async onApplicationBootstrap(): Promise<void> {
    if (!this.config.compactionEnabled) {
      this.logger.log('Background storage compaction is disabled by configuration (COMPACTION_ENABLED=false).');
      return;
    }

    this.logger.log(
      `Starting BackgroundCompactionService (interval: ${this.config.compactionIntervalMs}ms, batchSize: ${this.config.compactionBatchSize}, maxWorkers: ${this.config.compactionMaxWorkers})`,
    );

    // Initial startup recovery: clean orphaned temporary staging files & expired claims
    try {
      this.recoverUseCase.execute();
      await this.lockCoordinator.recoverStaleClaims();
    } catch (err: unknown) {
      this.logger.warn(`Startup compaction recovery warning: ${String(err)}`);
    }

    // Schedule background loop
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.compactionIntervalMs);
    this.timer.unref();

    // Trigger initial tick asynchronously
    setImmediate(() => {
      void this.tick();
    });
  }

  public async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.inFlightWork) {
      try {
        await this.inFlightWork;
      } catch {
        // Ignore during shutdown
      }
    }
    this.logger.log('BackgroundCompactionService stopped gracefully.');
  }

  /**
   * Executes a scheduled tick of the background compaction cycle.
   */
  private async tick(): Promise<void> {
    if (this.stopped || this.isProcessing) return;

    this.isProcessing = true;
    try {
      this.inFlightWork = this.compactOnce();
      await this.inFlightWork;
    } catch (err: unknown) {
      this.logger.error(`Unhandled error during background compaction cycle: ${String(err)}`);
    } finally {
      this.inFlightWork = undefined;
      this.isProcessing = false;
    }
  }

  /**
   * Executes a single compaction cycle across discovered eligible segments.
   * Publicly accessible for automated tests, maintenance scripts, and scheduled triggers.
   */
  public async compactOnce(options?: CompactionCycleOptions): Promise<CompactionProgress> {
    const startTimeNs = process.hrtime.bigint();
    const cycleId = `cycle-${Date.now()}`;
    const correlationId = options?.correlationId ?? `compaction-${cycleId}`;
    const batchSize = options?.batchSize ?? this.config.compactionBatchSize;
    const maxWorkers = Math.max(1, options?.maxWorkers ?? this.config.compactionMaxWorkers);

    this.audit.recordSecurityEvent({
      eventType: 'COMPACTION_CYCLE_STARTED',
      correlationId,
      detail: `Started compaction cycle ${cycleId} (batchSize: ${batchSize}, maxWorkers: ${maxWorkers})`,
    });

    // 1. Cycle recovery: clean expired claims before processing
    const staleClaimsRecovered = await this.lockCoordinator.recoverStaleClaims();
    if (staleClaimsRecovered > 0) {
      this.logger.log(`Recovered ${staleClaimsRecovered} expired compaction claims before cycle`);
    }

    // 2. Discover eligible segments
    const eligibleSegments = await this.discoveryService.discoverEligibleSegments(batchSize, correlationId);

    const totalDiscovered = eligibleSegments.length;
    let totalClaimed = 0;
    let totalConverted = 0;
    let totalReused = 0;
    let totalFailed = 0;
    let totalSkipped = 0;
    let inputBytesProcessed = 0;
    let outputBytesGenerated = 0;
    let totalRecordsCompacted = 0;
    const jobResults: CompactionJobResult[] = [];

    // 3. Filter out segments in backoff or exhausted retries
    const now = Date.now();
    const actionableSegments = eligibleSegments.filter((item) => {
      const segmentKey = this.lockCoordinator.buildSegmentKey(item.descriptor);
      const tracker = this.failureTrackers.get(segmentKey);
      if (!tracker) return true;

      // Exhausted retries (terminal failure)
      if (tracker.terminal || tracker.failureCount >= this.config.compactionMaxRetries) {
        totalSkipped++;
        return false;
      }

      // Exponential backoff check: backoffMs * 2^(failures - 1)
      const backoffDelay = this.config.compactionRetryBackoffMs * Math.pow(2, tracker.failureCount - 1);
      if (now - tracker.lastFailureTime < backoffDelay) {
        totalSkipped++;
        return false;
      }

      return true;
    });

    // 4. Bounded concurrent worker execution
    const chunks: (typeof actionableSegments)[] = [];
    for (let i = 0; i < actionableSegments.length; i += maxWorkers) {
      chunks.push(actionableSegments.slice(i, i + maxWorkers));
    }

    for (const chunk of chunks) {
      if (this.stopped) break;

      const promises = chunk.map(async (item) => {
        const descriptor = item.descriptor;
        const segmentKey = this.lockCoordinator.buildSegmentKey(descriptor);

        // A. Claim the segment via distributed coordinator
        const handle = await this.lockCoordinator.claimSegment(descriptor, correlationId);
        if (!handle) {
          totalSkipped++;
          return null; // Claimed by another worker, active lock, or coordination failure (fail closed)
        }

        totalClaimed++;

        // B. Set up active synchronized heartbeat renewal
        const heartbeatInterval = Math.max(200, Math.floor(handle.leaseTtlMs / 3));
        const heartbeat = new CompactionHeartbeat(
          this.lockCoordinator,
          handle,
          heartbeatInterval,
          this.logger,
          descriptor.segmentFilename,
          () => this.stopped,
        );

        try {
          // C. Materialize to Parquet reusing DuckDB converter with pre-publication fencing and fenced boundary
          const result = await this.materializeUseCase.execute(descriptor, correlationId, {
            verifyOwnership: async () => {
              if (heartbeat.isRevoked()) return false;
              return this.lockCoordinator.verifyOwnership(handle);
            },
            executeWithFencing: async (publishFn) => {
              if (heartbeat.isRevoked()) {
                throw new Error(`Publication fenced: lease revoked for ${descriptor.segmentFilename}`);
              }
              return this.lockCoordinator.executeFencedPublication(handle, publishFn);
            },
          });

          if (result.success) {
            // Success: clear failure tracker and persist state
            this.failureTrackers.delete(segmentKey);
            this.clearedFailureKeys.add(segmentKey);
            this.savePersistentFailures();

            totalConverted++;
            if (result.jobId === 'reused') totalReused++;
            inputBytesProcessed += result.inputBytes;
            outputBytesGenerated += result.outputBytes;
            totalRecordsCompacted += result.recordCount;

            const jobResult: CompactionJobResult = {
              segmentId: descriptor.segmentFilename,
              tenantId: descriptor.tenantId,
              projectId: descriptor.projectId,
              success: true,
              durationMs: result.durationMs,
              inputBytes: result.inputBytes,
              outputBytes: result.outputBytes,
              recordCount: result.recordCount,
              isLegalHold: item.isLegalHold,
            };
            jobResults.push(jobResult);

            if (item.isLegalHold) {
              this.audit.recordSecurityEvent({
                eventType: 'COMPACTION_LEGAL_HOLD_PRESERVED',
                tenantId: descriptor.tenantId,
                projects: [descriptor.projectId],
                correlationId,
                detail: `Segment ${descriptor.segmentFilename} compacted under active legal hold: ${result.recordCount} rows verified, source JSONL preserved`,
              });
            }

            this.audit.recordSecurityEvent({
              eventType: 'COMPACTION_SEGMENT_COMPLETED',
              tenantId: descriptor.tenantId,
              projects: [descriptor.projectId],
              correlationId,
              durationMs: result.durationMs,
              detail: `Compacted ${descriptor.segmentFilename} (${result.recordCount} records, ${result.outputBytes} bytes in ${result.durationMs}ms)`,
            });

            return jobResult;
          } else {
            // Failure: update failure tracker with bounded retry limit
            totalFailed++;
            const currentTracker = this.failureTrackers.get(segmentKey) ?? {
              failureCount: 0,
              firstFailureTime: Date.now(),
              lastFailureTime: 0,
              lastError: '',
              terminal: false,
            };
            currentTracker.failureCount++;
            currentTracker.lastFailureTime = Date.now();
            currentTracker.lastError = result.error ?? 'Unknown conversion error';
            currentTracker.terminal = currentTracker.failureCount >= this.config.compactionMaxRetries;

            this.failureTrackers.set(segmentKey, currentTracker);
            this.clearedFailureKeys.delete(segmentKey);
            this.savePersistentFailures();

            const jobResult: CompactionJobResult = {
              segmentId: descriptor.segmentFilename,
              tenantId: descriptor.tenantId,
              projectId: descriptor.projectId,
              success: false,
              durationMs: result.durationMs,
              inputBytes: result.inputBytes,
              outputBytes: 0,
              recordCount: 0,
              error: result.error,
              isLegalHold: item.isLegalHold,
            };
            jobResults.push(jobResult);

            this.audit.recordSecurityEvent({
              eventType: currentTracker.terminal
                ? 'COMPACTION_SEGMENT_FAILED'
                : 'COMPACTION_SEGMENT_RETRY',
              tenantId: descriptor.tenantId,
              projects: [descriptor.projectId],
              correlationId,
              detail: `Compaction attempt ${currentTracker.failureCount} failed for ${descriptor.segmentFilename}: ${result.error}`,
            });

            return jobResult;
          }
        } finally {
          await heartbeat.stop();
          // Release distributed claim verifying generation under mutex
          await this.lockCoordinator.releaseClaim(handle);
        }
      });

      await Promise.all(promises);
    }

    const durationMs = Math.round(Number(process.hrtime.bigint() - startTimeNs) / 1_000_000);

    const progress: CompactionProgress = {
      cycleId,
      startTime: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs,
      totalDiscovered,
      totalClaimed,
      totalConverted,
      totalReused,
      totalFailed,
      totalSkipped,
      inputBytesProcessed,
      outputBytesGenerated,
      totalRecordsCompacted,
      jobResults,
    };

    this.audit.recordSecurityEvent({
      eventType: 'COMPACTION_CYCLE_COMPLETED',
      correlationId,
      durationMs,
      detail: `Compaction cycle ${cycleId} finished in ${durationMs}ms: ${totalConverted} converted, ${totalFailed} failed, ${totalSkipped} skipped`,
      metadata: {
        cycleId,
        durationMs,
        totalDiscovered,
        totalClaimed,
        totalConverted,
        totalFailed,
        totalSkipped,
      },
    });

    return progress;
  }

  /**
   * Returns current failure trackers for diagnostics.
   */
  public getFailureTrackers(): ReadonlyMap<string, FailureTracker> {
    return new Map(this.failureTrackers);
  }

  /**
   * Clears a specific segment failure tracker (explicit operator recovery path).
   */
  public clearFailure(segmentKey: string): void {
    this.failureTrackers.delete(segmentKey);
    this.clearedFailureKeys.add(segmentKey);
    this.savePersistentFailures();
  }

  /**
   * Resets all failure trackers (operator recovery & test fixtures).
   */
  public resetFailureTrackers(): void {
    this.failureTrackers.clear();
    this.clearedFailureKeys.clear();
    try {
      if (fs.existsSync(this.failureStatePath)) {
        fs.unlinkSync(this.failureStatePath);
      }
    } catch {
      // safe cleanup
    }
  }

  /**
   * Loads persisted failure records from disk across service restarts.
   * Gracefully quarantines corrupted or truncated files without crashing.
   */
  private loadPersistentFailures(): void {
    try {
      if (!fs.existsSync(this.failureStatePath)) return;
      const raw = fs.readFileSync(this.failureStatePath, 'utf8');
      const state = JSON.parse(raw) as PersistentFailureState;
      if (state && state.failures) {
        for (const [key, record] of Object.entries(state.failures)) {
          this.failureTrackers.set(key, {
            failureCount: record.failureCount,
            firstFailureTime: record.firstFailureTime,
            lastFailureTime: record.lastFailureTime,
            lastError: record.lastError,
            terminal: record.terminal,
          });
        }
      }
    } catch (err: unknown) {
      this.logger.warn(`Failed reading persistent compaction failure state: ${String(err)}`);
      try {
        const corruptPath = `${this.failureStatePath}.corrupt-${Date.now()}`;
        if (fs.existsSync(this.failureStatePath)) {
          fs.renameSync(this.failureStatePath, corruptPath);
          this.logger.warn(`Quarantined corrupted failure state to ${corruptPath}`);
        }
      } catch {
        // ignore
      }
    }
  }

  private syncSleepMs(ms: number): void {
    if (ms <= 0) return;
    try {
      Atomics.wait(this.stateSleepArray, 0, 0, ms);
    } catch {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        // fallback brief wait if Atomics is unavailable
      }
    }
  }

  private atomicCreateLockFileSync(targetPath: string, content: string): 'CREATED' | 'EEXIST' {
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
      if (code === 'EEXIST') return 'EEXIST';
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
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
          if ((directErr as NodeJS.ErrnoException).code === 'EEXIST') return 'EEXIST';
          throw directErr;
        }
      }
      throw err;
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }

  private isStateLockRecoverableSync(
    lockPath: string,
    hostname: string,
  ): { recoverable: boolean; lockId?: string } {
    try {
      const stat = fs.statSync(lockPath);
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as {
        lockId?: string;
        pid?: number;
        hostname?: string;
        expiresAt?: number;
        leaseTtlMs?: number;
      };
      if (!parsed || typeof parsed.lockId !== 'string') {
        return { recoverable: Date.now() - stat.mtimeMs > 1000 };
      }
      if (parsed.hostname === hostname && typeof parsed.pid === 'number') {
        if (parsed.pid === process.pid) {
          // Another owner in same PID shouldn't exist during synchronous save, unless orphaned
          return {
            recoverable: typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt,
            lockId: parsed.lockId,
          };
        }
        return { recoverable: !isProcessAlive(parsed.pid), lockId: parsed.lockId };
      }
      const ttl = Math.max(5000, parsed.leaseTtlMs ?? 30_000);
      const expired = typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt;
      const mtimeStale = Date.now() - stat.mtimeMs > ttl;
      return { recoverable: expired && mtimeStale, lockId: parsed.lockId };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { recoverable: false };
      }
      try {
        const stat = fs.statSync(lockPath);
        return { recoverable: Date.now() - stat.mtimeMs > 1000 };
      } catch {
        return { recoverable: false };
      }
    }
  }

  /**
   * Atomically persists bounded failure records to disk.
   * Merges on-disk state with in-memory state under an ownership-verified file lock.
   * FAILS CLOSED: if the state lock cannot be acquired, never overwrites disk state unlocked.
   */
  private savePersistentFailures(): boolean {
    const lockPath = `${this.failureStatePath}.lock`;
    const gatePath = `${lockPath}.gate`;
    const myLockId = crypto.randomUUID();
    const myHostname = os.hostname();
    const lockLeaseMs = Math.max(5000, this.config.compactionMutexLeaseTtlMs);

    const tryAcquireLock = (): boolean => {
      const now = Date.now();
      const payload = JSON.stringify({
        lockId: myLockId,
        pid: process.pid,
        hostname: myHostname,
        acquiredAt: now,
        leaseTtlMs: lockLeaseMs,
        expiresAt: now + lockLeaseMs,
      });

      if (this.atomicCreateLockFileSync(lockPath, payload) === 'CREATED') {
        return true;
      }

      const evalResult = this.isStateLockRecoverableSync(lockPath, myHostname);
      if (!evalResult.recoverable) {
        return false;
      }

      const gateId = crypto.randomUUID();
      const gatePayload = JSON.stringify({
        gateId,
        pid: process.pid,
        hostname: myHostname,
        createdAt: Date.now(),
      });
      if (this.atomicCreateLockFileSync(gatePath, gatePayload) !== 'CREATED') {
        return false;
      }

      try {
        if (!fs.existsSync(lockPath)) {
          return this.atomicCreateLockFileSync(lockPath, payload) === 'CREATED';
        }
        const reEval = this.isStateLockRecoverableSync(lockPath, myHostname);
        if (!reEval.recoverable) {
          return false;
        }
        if (evalResult.lockId && reEval.lockId && evalResult.lockId !== reEval.lockId) {
          return false;
        }
        fs.unlinkSync(lockPath);
        return this.atomicCreateLockFileSync(lockPath, payload) === 'CREATED';
      } catch {
        return false;
      } finally {
        try {
          if (fs.existsSync(gatePath)) {
            const gRaw = fs.readFileSync(gatePath, 'utf8');
            const gParsed = JSON.parse(gRaw) as { gateId?: string };
            if (gParsed.gateId === gateId) {
              fs.unlinkSync(gatePath);
            }
          }
        } catch {
          // ignore
        }
      }
    };

    const safeReleaseStateLock = (): void => {
      try {
        if (!fs.existsSync(lockPath)) return;
        const raw = fs.readFileSync(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as { lockId?: string };
        if (parsed.lockId === myLockId) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // never delete an unverified or replaced lock file
      }
    };

    try {
      const stateDir = path.dirname(this.failureStatePath);
      this.pathSafety.ensureDirectoryExists(stateDir);

      let locked = false;
      const waitBudgetMs = Math.min(500, Math.max(50, this.config.compactionMutexTimeoutMs));
      const deadline = Date.now() + waitBudgetMs;

      while (true) {
        if (tryAcquireLock()) {
          locked = true;
          break;
        }
        if (Date.now() >= deadline) break;
        this.syncSleepMs(15);
      }

      if (!locked) {
        this.logger.warn(
          `Failed closed saving persistent compaction failure state: could not acquire ${lockPath} within ${waitBudgetMs}ms`,
        );
        this.audit.recordSecurityEvent({
          eventType: 'COMPACTION_FAILURE_STATE_LOCK_FAILED',
          detail: `Skipped unlocked state write for ${this.failureStatePath} after failing to acquire state lock`,
        });
        return false;
      }

      try {
        const onDiskFailures: Record<string, PersistentFailureRecord> = {};
        if (fs.existsSync(this.failureStatePath)) {
          try {
            const raw = fs.readFileSync(this.failureStatePath, 'utf8');
            const parsed = JSON.parse(raw) as PersistentFailureState;
            if (parsed && parsed.failures) {
              Object.assign(onDiskFailures, parsed.failures);
            }
          } catch {
            // Quarantine corrupted state file before writing clean state
            try {
              const corruptPath = `${this.failureStatePath}.corrupt-${Date.now()}`;
              fs.renameSync(this.failureStatePath, corruptPath);
              this.logger.warn(`Quarantined corrupted failure state during save to ${corruptPath}`);
            } catch {
              // ignore
            }
          }
        }

        // Remove keys explicitly cleared by this worker
        for (const clearedKey of this.clearedFailureKeys) {
          delete onDiskFailures[clearedKey];
        }

        // Merge in-memory failures over on-disk failures
        for (const [key, val] of this.failureTrackers.entries()) {
          const existing = onDiskFailures[key];
          if (!existing || val.lastFailureTime >= existing.lastFailureTime) {
            onDiskFailures[key] = {
              segmentKey: key,
              failureCount: val.failureCount,
              firstFailureTime: val.firstFailureTime,
              lastFailureTime: val.lastFailureTime,
              lastError: val.lastError,
              terminal: val.terminal,
            };
          }
        }

        // Bound to most recent 1,000 entries
        const sortedEntries = Object.entries(onDiskFailures)
          .sort((a, b) => a[1].lastFailureTime - b[1].lastFailureTime)
          .slice(-1000);

        const boundedFailures: Record<string, PersistentFailureRecord> = {};
        for (const [k, v] of sortedEntries) {
          boundedFailures[k] = v;
        }

        const state: PersistentFailureState = {
          version: '1.0',
          updatedAt: new Date().toISOString(),
          failures: boundedFailures,
        };

        const tmpPath = `${this.failureStatePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
        fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
        fs.renameSync(tmpPath, this.failureStatePath);
        this.clearedFailureKeys.clear();
        return true;
      } finally {
        safeReleaseStateLock();
      }
    } catch (err: unknown) {
      this.logger.warn(`Failed persisting compaction failure state: ${String(err)}`);
      return false;
    }
  }
}
