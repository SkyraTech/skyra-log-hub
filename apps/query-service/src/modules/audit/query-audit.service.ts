import { Injectable, Logger } from '@nestjs/common';
import { QueryConfigService } from '../../config/query-config.service.js';

export type QueryAuditEventType =
  | 'AUTH_FAILURE'
  | 'AUTH_SUCCESS'
  | 'FORBIDDEN_SCOPE_REJECTED'
  | 'CROSS_TENANT_REJECTED'
  | 'PATH_TRAVERSAL_ATTEMPT'
  | 'ARCHIVE_INTEGRITY_VIOLATION'
  | 'DISCOVERY_COMPLETED'
  | 'QUERY_PLAN_CONSTRUCTED'
  | 'QUERY_EXECUTED'
  | 'SEARCH_EXECUTED'
  | 'EVENT_LOOKUP'
  | 'CURSOR_TAMPERED'
  | 'AGGREGATION_REQUESTED'
  | 'AGGREGATION_COMPLETED'
  | 'FACETS_REQUESTED'
  | 'FACETS_COMPLETED'
  | 'ANALYTICS_REJECTED'
  | 'ANALYTICS_TIMEOUT'
  | 'PARQUET_MATERIALIZATION_STARTED'
  | 'PARQUET_MATERIALIZATION_COMPLETED'
  | 'PARQUET_MATERIALIZATION_FAILED'
  | 'PARQUET_CACHE_VERIFICATION_FAILED'
  | 'PARQUET_CACHE_INVALIDATED'
  | 'PARQUET_CACHE_REBUILT'
  | 'HYBRID_QUERY_PLANNED'
  | 'HYBRID_QUERY_JSONL_FALLBACK'
  | 'COMPACTION_CYCLE_STARTED'
  | 'COMPACTION_CYCLE_COMPLETED'
  | 'COMPACTION_SEGMENT_CLAIMED'
  | 'COMPACTION_SEGMENT_COMPLETED'
  | 'COMPACTION_SEGMENT_FAILED'
  | 'COMPACTION_SEGMENT_RETRY'
  | 'COMPACTION_STALE_CLAIM_RECOVERED'
  | 'COMPACTION_LEGAL_HOLD_PRESERVED'
  | 'COMPACTION_LEGAL_HOLD_DEFERRED'
  | 'COMPACTION_LOCK_COORDINATION_FAILED'
  | 'COMPACTION_STALE_RELEASE_IGNORED'
  | 'COMPACTION_PUBLICATION_FENCED'
  | 'COMPACTION_SEGMENT_PUBLISHED'
  | 'COMPACTION_STALE_RECOVERY_SKIPPED'
  | 'COMPACTION_MUTEX_CONTENTION'
  | 'COMPACTION_STALE_MUTEX_RECOVERED'
  | 'COMPACTION_FAILURE_STATE_LOCK_FAILED';

export interface QueryAuditEvent {
  eventType: QueryAuditEventType;
  principalId?: string;
  tenantId?: string;
  projects?: readonly string[];
  correlationId?: string;
  clientIp?: string;
  detail: string;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class QueryAuditService {
  private readonly logger = new Logger(QueryAuditService.name);

  constructor(private readonly config: QueryConfigService) {}

  public recordSecurityEvent(event: QueryAuditEvent): void {
    if (!this.config.enableAuditLogging) return;

    const payload = {
      timestamp: new Date().toISOString(),
      ...event,
    };

    if (
      event.eventType === 'AUTH_FAILURE' ||
      event.eventType === 'FORBIDDEN_SCOPE_REJECTED' ||
      event.eventType === 'CROSS_TENANT_REJECTED' ||
      event.eventType === 'PATH_TRAVERSAL_ATTEMPT' ||
      event.eventType === 'ARCHIVE_INTEGRITY_VIOLATION'
    ) {
      this.logger.warn(`[SECURITY_AUDIT] ${JSON.stringify(payload)}`);
    } else {
      this.logger.log(`[OPERATIONAL_AUDIT] ${JSON.stringify(payload)}`);
    }
  }
}
