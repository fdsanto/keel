import type { EncryptedCredentialsEnvelope } from "@/db/schema";
import type {
  ActionPolicy,
  ChangeEvent,
  ConnectorType,
  Environment,
  HealthCheckStatus,
  Incident,
  PolicyMode,
  RankedSuspect,
  RollbackExecutionStatus,
  SymptomEvent,
  VerificationStatus,
  WebhookDeliveryStatus,
} from "@/lib/adapters/types";

export interface StoredConnectorConfig {
  id: string;
  environmentId: string;
  connectorType: ConnectorType;
  enabled: boolean;
  webhookSecretEncrypted: string;
  credentials: EncryptedCredentialsEnvelope | Record<string, never>;
  updatedAt: string;
}

export interface WebhookDeliveryLogInput {
  environmentId: string;
  source: string;
  eventType: "symptom" | "change" | null;
  status: WebhookDeliveryStatus;
  httpStatus: number;
  externalId?: string | null;
  resolvedService?: string | null;
  summary?: string | null;
  rawPayload?: unknown;
  normalizedEvent?: Record<string, unknown> | null;
}

export interface RollbackExecutionRecord {
  id: string;
  environmentId: string;
  incidentId: string;
  changeEventId: string;
  connectorType: ConnectorType;
  actionName: string;
  modeUsed: PolicyMode;
  triggeredBy: string;
  status: RollbackExecutionStatus;
  message: string | null;
  externalUrl: string | null;
  healthCheckStatus: HealthCheckStatus;
  createdAt: string;
  verifiedAt: string | null;
}

export interface CreateRollbackExecutionInput {
  environmentId: string;
  incidentId: string;
  changeEventId: string;
  connectorType: ConnectorType;
  actionName: string;
  modeUsed: PolicyMode;
  triggeredBy: string;
  status?: RollbackExecutionStatus;
  message?: string | null;
  externalUrl?: string | null;
}

/**
 * Environment-scoped persistence contract shared by the webhook ingestion
 * pipeline, correlation orchestrator, rollback runner, and health-check worker.
 */
export interface KeelRepository {
  findEnvironmentBySlug(slug: string): Promise<Environment | null>;
  findEnvironmentById(environmentId: string): Promise<Environment | null>;

  findConnectorConfig(
    environmentId: string,
    connectorType: ConnectorType
  ): Promise<StoredConnectorConfig | null>;

  resolveServiceAlias(
    environmentId: string,
    source: string,
    externalName: string
  ): Promise<string>;

  insertSymptomEvent(
    event: Omit<SymptomEvent, "id">
  ): Promise<{ inserted: boolean; event: SymptomEvent | null }>;

  insertChangeEvent(
    event: Omit<ChangeEvent, "id">
  ): Promise<{ inserted: boolean; event: ChangeEvent | null }>;

  logWebhookDelivery(entry: WebhookDeliveryLogInput): Promise<void>;

  findRecentChangeEvents(
    environmentId: string,
    fromIso: string,
    toIso: string
  ): Promise<ChangeEvent[]>;

  findChangeEventById(
    environmentId: string,
    changeEventId: string
  ): Promise<ChangeEvent | null>;

  findActionPolicy(
    environmentId: string,
    connectorType: ConnectorType,
    actionName: string
  ): Promise<ActionPolicy | null>;

  createIncident(input: {
    environmentId: string;
    symptomEventId: string;
    rankedSuspects: RankedSuspect[];
    verificationStatus?: VerificationStatus;
  }): Promise<Incident>;

  findIncidentById(
    environmentId: string,
    incidentId: string
  ): Promise<Incident | null>;

  updateIncident(
    environmentId: string,
    incidentId: string,
    patch: Partial<
      Pick<
        Incident,
        | "status"
        | "executedRollbackId"
        | "resolvedAt"
        | "slackThreadTs"
        | "verificationStatus"
      >
    >
  ): Promise<Incident | null>;

  createRollbackExecution(
    input: CreateRollbackExecutionInput
  ): Promise<RollbackExecutionRecord>;

  findRollbackExecutionById(
    environmentId: string,
    rollbackExecutionId: string
  ): Promise<RollbackExecutionRecord | null>;

  updateRollbackExecution(
    environmentId: string,
    rollbackExecutionId: string,
    patch: Partial<
      Pick<
        RollbackExecutionRecord,
        "status" | "message" | "externalUrl" | "healthCheckStatus" | "verifiedAt"
      >
    >
  ): Promise<RollbackExecutionRecord | null>;

  hasNewSevereSymptomSince(
    environmentId: string,
    service: string,
    sinceIso: string
  ): Promise<boolean>;
}
