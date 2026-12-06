import type { EncryptedCredentialsEnvelope } from "@/db/schema";
import type {
  ActionPolicy,
  ConnectorType,
  Environment,
} from "@/lib/adapters/types";
import type { StoredConnectorConfig } from "@/lib/ingest/repository";
import type {
  DeliveryFilter,
  PolicyUpdateItem,
  ServiceAliasItem,
  WebhookDeliveryItem,
} from "./types";

export interface CreateEnvironmentInput {
  name: string;
  slug: string;
  slackChannelId: string | null;
}

export interface UpdateEnvironmentInput {
  name?: string;
  slug?: string;
  slackChannelId?: string | null;
  autoHealPaused?: boolean;
  rateLimitMaxRollbacks?: number;
  rateLimitWindowMinutes?: number;
  cooldownOnHealthCheckFailure?: boolean;
  cooldownMinutes?: number;
}

export interface UpsertConnectorConfigInput {
  enabled: boolean;
  webhookSecretEncrypted: string;
  credentials: EncryptedCredentialsEnvelope | Record<string, never>;
}

export interface ConnectorDeliveryStats {
  lastEventAt: string | null;
  recentAuthErrorCount: number;
}

export interface ControlPlaneStore {
  listEnvironments(): Promise<Environment[]>;
  findEnvironmentById(envId: string): Promise<Environment | null>;
  findEnvironmentBySlug(slug: string): Promise<Environment | null>;
  createEnvironment(input: CreateEnvironmentInput): Promise<Environment>;
  updateEnvironment(
    envId: string,
    patch: UpdateEnvironmentInput
  ): Promise<Environment | null>;

  listConnectorConfigs(envId: string): Promise<StoredConnectorConfig[]>;
  findConnectorConfig(
    envId: string,
    connectorType: ConnectorType
  ): Promise<StoredConnectorConfig | null>;
  upsertConnectorConfig(
    envId: string,
    connectorType: ConnectorType,
    data: UpsertConnectorConfigInput
  ): Promise<StoredConnectorConfig>;
  getConnectorDeliveryStats(
    envId: string,
    authErrorSinceIso: string
  ): Promise<Map<string, ConnectorDeliveryStats>>;

  listServiceAliases(envId: string): Promise<ServiceAliasItem[]>;
  createServiceAlias(input: {
    environmentId: string;
    source: string;
    externalName: string;
    canonicalService: string;
  }): Promise<ServiceAliasItem>;
  deleteServiceAlias(envId: string, aliasId: string): Promise<boolean>;

  listWebhookDeliveries(
    envId: string,
    filters: DeliveryFilter
  ): Promise<WebhookDeliveryItem[]>;

  listActionPolicies(envId: string): Promise<ActionPolicy[]>;
  upsertActionPolicies(
    envId: string,
    updates: PolicyUpdateItem[]
  ): Promise<ActionPolicy[]>;
}
