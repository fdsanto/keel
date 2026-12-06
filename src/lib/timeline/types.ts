import type {
  ChangeEvent,
  ChangeType,
  ConnectorType,
  HealthCheckStatus,
  IncidentStatus,
  PolicyMode,
  RollbackExecutionStatus,
  Severity,
  SymptomEvent,
  VerificationStatus,
} from "@/lib/adapters/types";
import type { PolicyDecision } from "@/lib/engine/policy";
import type { RollbackExecutionRecord } from "@/lib/ingest/repository";

export interface EnrichedSuspect {
  changeEventId: string;
  score: number;
  reasons: string[];
  change: ChangeEvent | null;
  policyPreview: Pick<
    PolicyDecision,
    | "configuredMode"
    | "effectiveMode"
    | "allowOneClickApprove"
    | "canExecuteRollback"
    | "triggeredBreakers"
    | "reasons"
  > | null;
}

export interface EnrichedIncident {
  id: string;
  environmentId: string;
  symptomEventId: string;
  status: IncidentStatus;
  verificationStatus: VerificationStatus;
  slackThreadTs: string | null;
  executedRollbackId: string | null;
  createdAt: string;
  resolvedAt: string | null;
  symptom: SymptomEvent | null;
  suspects: EnrichedSuspect[];
  rollbacks: RollbackExecutionRecord[];
}

export type TimelineFeedEntry =
  | {
      kind: "symptom";
      id: string;
      timestamp: string;
      service: string;
      tenantId: string | null;
      source: string;
      title: string;
      severity: Severity;
      errorRate: number | null;
      rawUrl: string | null;
    }
  | {
      kind: "change";
      id: string;
      timestamp: string;
      service: string;
      tenantId: string | null;
      source: string;
      summary: string;
      changeType: ChangeType;
      reversible: boolean;
      stateful: boolean;
      rollbackAction: string | null;
    }
  | {
      kind: "rollback";
      id: string;
      timestamp: string;
      incidentId: string;
      connectorType: ConnectorType;
      actionName: string;
      modeUsed: PolicyMode;
      triggeredBy: string;
      status: RollbackExecutionStatus;
      healthCheckStatus: HealthCheckStatus;
      message: string | null;
      externalUrl: string | null;
    };

export interface EnvironmentTimelineData {
  incidents: EnrichedIncident[];
  feed: TimelineFeedEntry[];
  counts: {
    open: number;
    rolledBack: number;
    resolved: number;
    dismissed: number;
    symptoms: number;
    changes: number;
    rollbacks: number;
  };
}
