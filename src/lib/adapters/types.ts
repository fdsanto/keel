export const CONNECTOR_TYPES = [
  "sentry",
  "datadog",
  "aws_sns",
  "launchdarkly",
  "custom_webhook",
  "github",
  "argocd",
  "k8s_agent",
  "aws_eventbridge",
  "slack",
] as const;

export type ConnectorType = (typeof CONNECTOR_TYPES)[number];

export const CONNECTOR_CATEGORIES = [
  "symptom_source",
  "flags_config",
  "code_deploys_cloud",
  "action_ui",
] as const;

export type ConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number];

export const POLICY_MODES = [
  "disabled",
  "notify_only",
  "one_click",
  "auto_heal",
] as const;

export type PolicyMode = (typeof POLICY_MODES)[number];

export const CHANGE_TYPES = [
  "feature_flag",
  "tenant_setting",
  "deployment",
  "infra",
  "code_merge",
] as const;

export type ChangeType = (typeof CHANGE_TYPES)[number];

export const SEVERITIES = ["p0", "p1", "p2"] as const;

export type Severity = (typeof SEVERITIES)[number];

export const INCIDENT_STATUSES = [
  "open",
  "verifying",
  "rolled_back",
  "dismissed",
  "resolved",
  "rollback_failed",
] as const;

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const VERIFICATION_STATUSES = ["skipped", "passed", "failed"] as const;

export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const WEBHOOK_DELIVERY_STATUSES = [
  "ok",
  "invalid_hmac",
  "duplicate",
  "error",
] as const;

export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export const ROLLBACK_EXECUTION_STATUSES = [
  "pending",
  "succeeded",
  "failed",
] as const;

export type RollbackExecutionStatus = (typeof ROLLBACK_EXECUTION_STATUSES)[number];

export const HEALTH_CHECK_STATUSES = [
  "pending",
  "passed",
  "failed",
  "skipped",
] as const;

export type HealthCheckStatus = (typeof HEALTH_CHECK_STATUSES)[number];

export interface Environment {
  id: string;
  name: string;
  slug: string;
  slackChannelId: string | null;
  autoHealPaused: boolean;
  rateLimitMaxRollbacks: number;
  rateLimitWindowMinutes: number;
  cooldownOnHealthCheckFailure: boolean;
  cooldownMinutes: number;
  createdAt: string;
}

export interface ActionPolicy {
  id: string;
  environmentId: string;
  connectorType: ConnectorType;
  actionName: string;
  mode: PolicyMode;
  minConfidenceScore: number;
  allowedApproverGroup: string | null;
  updatedAt: string;
}

export interface ChangeEvent {
  id: string;
  environmentId: string;
  externalId: string;
  source: ConnectorType | string;
  timestamp: string; // ISO-8601
  service: string;
  tenantId: string | null;
  changeType: ChangeType;
  summary: string;
  diff: Record<string, unknown>;
  reversible: boolean;
  stateful: boolean;
  rollbackAction: string | null;
  rollbackPayload: Record<string, unknown> | null;
}

export interface SymptomEvent {
  id: string;
  environmentId: string;
  externalId: string;
  source: ConnectorType | string;
  timestamp: string; // ISO-8601
  severity: Severity;
  service: string;
  tenantId: string | null;
  title: string;
  errorRate: number | null;
  rawUrl: string | null;
  metadata: Record<string, unknown>;
}

export interface RankedSuspect {
  changeEventId: string;
  score: number;
  reasons: string[];
}

export interface Incident {
  id: string;
  environmentId: string;
  symptomEventId: string;
  status: IncidentStatus;
  rankedSuspects: RankedSuspect[];
  verificationStatus: VerificationStatus;
  slackThreadTs: string | null;
  executedRollbackId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/**
 * Core In-Process Adapter Contracts
 * All external integrations MUST implement these interfaces so the correlation
 * engine and database core remain 100% vendor-blind.
 */
export interface ActionDefinition {
  actionName: string; // e.g., 'toggle_flag_off'
  label: string; // UI display name
  defaultStateful: boolean; // true = hard-blocked from auto_heal
}

export interface SymptomAdapter {
  source: ConnectorType;
  verifySignature(rawBody: string, headers: Headers, secret: string): boolean;
  parseWebhook(
    rawBody: string,
    headers: Headers
  ): Promise<Omit<SymptomEvent, "id" | "environmentId">>;
}

export interface ChangeAdapter {
  source: ConnectorType;
  verifySignature(rawBody: string, headers: Headers, secret: string): boolean;
  parseWebhook(
    rawBody: string,
    headers: Headers
  ): Promise<Omit<ChangeEvent, "id" | "environmentId">>;
}

export interface RollbackExecutionResult {
  success: boolean;
  message: string;
  externalUrl?: string;
}

export interface RollbackExecutor {
  connectorType: ConnectorType;
  supportedActions: ActionDefinition[];
  execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult>;
}
