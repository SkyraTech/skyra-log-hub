import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { DuckDbInstanceManager } from '../../../query-execution/infrastructure/duckdb/duckdb-instance.manager.js';
import type { TrustedArchiveSegmentDescriptor } from '../../../archive-discovery/domain/archive-segment-descriptor.model.js';
import type {
  DerivedParquetMetadata,
  TrustedParquetSegmentDescriptor,
} from '../../domain/parquet-segment.model.js';
import type { MaterializationResult } from '../../domain/materialization-state.model.js';
import { ParquetPathSafetyService } from '../filesystem/parquet-path-safety.service.js';

@Injectable()
export class DuckDbParquetConverter {
  private readonly logger = new Logger(DuckDbParquetConverter.name);

  constructor(
    @Inject(forwardRef(() => DuckDbInstanceManager))
    private readonly instanceManager: DuckDbInstanceManager,
    private readonly pathSafety: ParquetPathSafetyService,
  ) {}

  public async convertSegment(
    canonicalDescriptor: TrustedArchiveSegmentDescriptor,
    jobId?: string,
    options?: {
      verifyOwnership?: () => Promise<boolean> | boolean;
      executeWithFencing?: <T>(fn: () => Promise<T> | T) => Promise<T>;
    },
  ): Promise<MaterializationResult> {
    const startTimeNs = process.hrtime.bigint();
    const effectiveJobId = jobId ?? crypto.randomUUID();

    const paths = this.pathSafety.resolveSegmentPaths(
      canonicalDescriptor.tenantId,
      canonicalDescriptor.projectId,
      canonicalDescriptor.environment,
      canonicalDescriptor.date,
      canonicalDescriptor.segmentFilename,
      effectiveJobId,
      canonicalDescriptor.sha256Checksum,
    );

    this.pathSafety.ensureDirectoryExists(paths.directory);
    this.pathSafety.ensureDirectoryExists(paths.stagingDirectory);

    const normalizedSource = canonicalDescriptor.resolvedPath.replace(/\\/g, '/').replaceAll("'","''");
    const normalizedStagingParquet = paths.stagingParquetPath.replace(/\\/g, '/').replaceAll("'","''");

    const conn = await this.instanceManager.createConnection();

    try {
      const verifySource=()=>{const stat=fs.lstatSync(canonicalDescriptor.resolvedPath);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==canonicalDescriptor.byteSize||crypto.createHash('sha256').update(fs.readFileSync(canonicalDescriptor.resolvedPath)).digest('hex')!==canonicalDescriptor.sha256Checksum)throw Error('Canonical source changed before derived publication');};
      verifySource();
      // 1. Convert JSONL -> Staging Parquet
      const copySql = `
        COPY (
          SELECT
            json_extract_string(json, '$."@timestamp"') AS "@timestamp",
            json_extract_string(json, '$.event.id') AS "event.id",
            regexp_extract(filename, '([^/\\\\]+)$', 1) AS "segment_id",
            CAST(row_number() OVER (
              PARTITION BY filename 
              ORDER BY 
                json_extract_string(json, '$."@timestamp"'), 
                json_extract_string(json, '$.event.id'), 
                md5(json)
            ) - 1 AS BIGINT) AS "record_offset",
            json_extract_string(json, '$.skyra.tenant_id') AS "tenant_id",
            json_extract_string(json, '$.skyra.project_id') AS "project_id",
            COALESCE(json_extract_string(json, '$.service.environment'), json_extract_string(json, '$.skyra.environment')) AS "environment",
            json_extract_string(json, '$.service.name') AS "service_name",
            json_extract_string(json, '$.log.level') AS "log_level",
            json_extract_string(json, '$.event.action') AS "event_action",
            json
          FROM read_ndjson_objects(['${normalizedSource}'], filename=true)
        ) TO '${normalizedStagingParquet}' (FORMAT PARQUET, COMPRESSION ZSTD);
      `;

      await conn.run(copySql);

      verifySource();
      // 2. Parquet Verification: Compare row counts
      const countReader = await conn.run(`SELECT CAST(count(*) AS BIGINT) FROM read_parquet(['${normalizedStagingParquet}'])`);
      const countRows = await countReader.getRows();
      const parquetCount = Number(countRows[0]?.[0] ?? 0);

      if (parquetCount !== canonicalDescriptor.recordCount) {
        throw new Error(
          `Parquet row count mismatch for ${canonicalDescriptor.segmentFilename}: expected ${canonicalDescriptor.recordCount}, produced ${parquetCount}`,
        );
      }

      // 3. Compute Parquet checksum and byte size
      const stagingStat = fs.statSync(paths.stagingParquetPath);
      const stagingBuf = fs.readFileSync(paths.stagingParquetPath);
      const parquetSha = crypto.createHash('sha256').update(stagingBuf).digest('hex');

      // 4. Construct derived manifest
      const baseName = canonicalDescriptor.segmentFilename.replace(/\.jsonl$/i, '');
      const metadata: DerivedParquetMetadata = {
        manifestVersion: '1.0',
        materializationVersion: '1.0',
        generationId: effectiveJobId,
        sourceSegmentId: canonicalDescriptor.segmentFilename,
        sourceTenantId: canonicalDescriptor.tenantId,
        sourceProjectId: canonicalDescriptor.projectId,
        sourceEnvironment: canonicalDescriptor.environment,
        sourcePartitionDate: canonicalDescriptor.date,
        sourceChecksum: canonicalDescriptor.sha256Checksum,
        sourceByteSize: canonicalDescriptor.byteSize,
        sourceRecordCount: canonicalDescriptor.recordCount,
        parquetFilename: path.basename(paths.parquetPath),
        parquetSha256Checksum: parquetSha,
        parquetByteSize: stagingStat.size,
        parquetRecordCount: parquetCount,
        state: 'READY',
        locatorScheme: 'deterministic_multi_key_v1',
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };

      const dataFd=fs.openSync(paths.stagingParquetPath,'r+');try{fs.fsyncSync(dataFd);}finally{fs.closeSync(dataFd);}
      const metadataFd=fs.openSync(paths.stagingMetadataPath,'wx',0o600);try{fs.writeFileSync(metadataFd,JSON.stringify(metadata,null,2));fs.fsyncSync(metadataFd);}finally{fs.closeSync(metadataFd);}

      // 4.5 Pre-publication fencing check
      if (options?.verifyOwnership) {
        const isOwner = await options.verifyOwnership();
        if (!isOwner) {
          throw new Error(
            `Publication fenced: lease ownership lost for segment ${canonicalDescriptor.segmentFilename}`,
          );
        }
      }

      // 5. Atomic Publication with Enforceable Fencing Boundary
      const doPublish = () => {
        this.atomicPublish(paths.stagingParquetPath, paths.parquetPath);
        this.atomicPublish(paths.stagingMetadataPath, paths.metadataPath);
      };

      if (options?.executeWithFencing) {
        await options.executeWithFencing(doPublish);
      } else {
        doPublish();
      }

      const durationMs = Number(process.hrtime.bigint() - startTimeNs) / 1_000_000;

      const descriptor: TrustedParquetSegmentDescriptor = {
        id: `pq-${canonicalDescriptor.id}`,
        canonicalSegmentId: canonicalDescriptor.segmentFilename,
        tenantId: canonicalDescriptor.tenantId,
        projectId: canonicalDescriptor.projectId,
        environment: canonicalDescriptor.environment,
        date: canonicalDescriptor.date,
        segmentFilename: canonicalDescriptor.segmentFilename,
        parquetFilename: metadata.parquetFilename,
        resolvedPath: paths.parquetPath,
        byteSize: metadata.parquetByteSize,
        recordCount: metadata.parquetRecordCount,
        sha256Checksum: metadata.parquetSha256Checksum,
        sourceChecksum: metadata.sourceChecksum,
        materializationVersion: metadata.materializationVersion,
        integrityStatus: 'VERIFIED',
        verifiedAt: metadata.completedAt,
      };

      return {
        success: true,
        jobId: effectiveJobId,
        canonicalSegmentId: canonicalDescriptor.segmentFilename,
        parquetDescriptor: descriptor,
        durationMs: Math.round(durationMs),
        inputBytes: canonicalDescriptor.byteSize,
        outputBytes: stagingStat.size,
        recordCount: parquetCount,
      };
    } catch (err: unknown) {
      this.cleanupStagingFiles(paths.stagingParquetPath, paths.stagingMetadataPath);
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Parquet materialization failed for ${canonicalDescriptor.segmentFilename}: ${msg}`);
      const durationMs = Number(process.hrtime.bigint() - startTimeNs) / 1_000_000;
      return {
        success: false,
        jobId: effectiveJobId,
        canonicalSegmentId: canonicalDescriptor.segmentFilename,
        error: msg,
        durationMs: Math.round(durationMs),
        inputBytes: canonicalDescriptor.byteSize,
        outputBytes: 0,
        recordCount: 0,
      };
    } finally {
      try {
        conn.closeSync();
      } catch {
        // ignore
      }
    }
  }

  private atomicPublish(stagingPath: string, finalPath: string): void {
    try{fs.linkSync(stagingPath,finalPath);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;if(fs.lstatSync(finalPath).isSymbolicLink()||!fs.readFileSync(finalPath).equals(fs.readFileSync(stagingPath)))throw Error('Existing derived artifact preserved; publication collision');}
    fs.unlinkSync(stagingPath);
    if(process.platform!=='win32'){const fd=fs.openSync(path.dirname(finalPath),'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
  }

  private cleanupStagingFiles(parquetPath: string, metadataPath: string): void {
    try {
      if (fs.existsSync(parquetPath)) fs.unlinkSync(parquetPath);
      if (fs.existsSync(metadataPath)) fs.unlinkSync(metadataPath);
    } catch {
      // ignore
    }
  }

  /**
   * Scans a staging directory and purges stale intermediate files older than maxAgeMs (crash recovery).
   */
  public cleanupOrphanedStagingFiles(stagingDir: string, maxAgeMs = 3600000): number {
    // File age cannot prove that another converter no longer owns a staging file.
    // Preserve unknown jobs; canonical JSONL is never a cleanup target here.
    void stagingDir;void maxAgeMs;return 0;
  }
}
