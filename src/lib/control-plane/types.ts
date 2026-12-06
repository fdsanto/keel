import type { CredentialFieldSpec } from "@/lib/adapters/catalog";
import type {
  ConnectorCategory,
  ConnectorType,
  PolicyMode,
  WebhookDeliveryStatus,
} from "@/lib/adapters/types";

export type ConnectorStatus =
  | "connected"
  | "not_configured"
  | "disabled"
  | "auth_error";

export interface ConnectorSummary {
  connectorType: ConnectorType;
  name: string;
  subtitle: string;
  category: ConnectorCategory;
  webhookBased: boolean;
  webhookPath: string | null;
  enabled: boolean;
  configured: boolean;
  status: ConnectorStatus;
  lastEventAt: string | null;
  recentAuthErrorCount: number;
  hasWebhookSecret: boolean;
  /** Keys of non-empty saved credentials (values are NEVER returned by GET). */
  configuredCredentialFields: string[];
  credentialFields: CredentialFieldSpec[];
  updatedAt: string | null;
}

export interface ServiceAliasItem {
  id: string;
  environmentId: string;
  source: string;
  externalName: string;
  canonicalService: string;
}

export interface WebhookDeliveryItem {
  id: string;
  environmentId: string;
  source: string;
  eventType: string | null;
  status: WebhookDeliveryStatus;
  httpStatus: number;
  externalId: string | null;
  resolvedService: string | null;
  summary: string | null;
  rawPayload: unknown;
  normalizedEvent: Record<string, unknown> | null;
  createdAt: string;
}

export interface DeliveryFilter {
  source?: string;
  eventType?: "symptom" | "change";
  status?: WebhookDeliveryStatus;
  limit?: number;
}

export interface PolicyMatrixRow {
  connectorType: ConnectorType;
  connectorName: string;
  actionName: string;
  label: string;
  defaultStateful: boolean;
  mode: PolicyMode;
  minConfidenceScore: number;
  allowedApproverGroup: string | null;
  updatedAt: string | null;
}

export interface PolicyUpdateItem {
  connectorType: ConnectorType;
  actionName: string;
  mode: PolicyMode;
  minConfidenceScore: number;
  allowedApproverGroup: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  checks: Array<{
    label: string;
    ok: boolean;
    detail: string;
  }>;
}

export class ControlPlaneError extends Error {
  constructor(
    public readonly httpStatus: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "ControlPlaneError";
  }
}
