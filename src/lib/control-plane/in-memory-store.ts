import crypto from "node:crypto";
import { listAllCatalogActions } from "@/lib/adapters/catalog";
import type {
  ActionPolicy,
  ConnectorType,
  Environment,
} from "@/lib/adapters/types";
import type { StoredConnectorConfig } from "@/lib/ingest/repository";
import type {
  ConnectorDeliveryStats,
  ControlPlaneStore,
  CreateEnvironmentInput,
  UpdateEnvironmentInput,
  UpsertConnectorConfigInput,
} from "./store";
import {
  ControlPlaneError,
  type DeliveryFilter,
  type PolicyUpdateItem,
  type ServiceAliasItem,
  type WebhookDeliveryItem,
} from "./types";

/**
 * Hermetic in-memory ControlPlaneStore for unit testing business logic and
 * security invariants without requiring a live PostgreSQL instance.
 */
export class InMemoryControlPlaneStore implements ControlPlaneStore {
  readonly environments: Environment[] = [];
  readonly connectorConfigs: StoredConnectorConfig[] = [];
  readonly serviceAliases: ServiceAliasItem[] = [];
  readonly deliveries: WebhookDeliveryItem[] = [];
  readonly actionPolicies: ActionPolicy[] = [];

  async listEnvironments(): Promise<Environment[]> {
    return [...this.environments];
  }

  async findEnvironmentById(envId: string): Promise<Environment | null> {
    return this.environments.find((e) => e.id === envId) ?? null;
  }

  async findEnvironmentBySlug(slug: string): Promise<Environment | null> {
    return this.environments.find((e) => e.slug === slug) ?? null;
  }

  async createEnvironment(input: CreateEnvironmentInput): Promise<Environment> {
    if (this.environments.some((e) => e.slug === input.slug)) {
      throw new ControlPlaneError(
        409,
        `Environment with slug "${input.slug}" already exists`
      );
    }
    const now = new Date().toISOString();
    const env: Environment = {
      id: crypto.randomUUID(),
      name: input.name,
      slug: input.slug,
      slackChannelId: input.slackChannelId,
      autoHealPaused: false,
      rateLimitMaxRollbacks: 2,
      rateLimitWindowMinutes: 60,
      cooldownOnHealthCheckFailure: true,
      cooldownMinutes: 30,
      createdAt: now,
    };
    this.environments.push(env);

    for (const item of listAllCatalogActions()) {
      this.actionPolicies.push({
        id: crypto.randomUUID(),
        environmentId: env.id,
        connectorType: item.connectorType,
        actionName: item.action.actionName,
        mode: "notify_only",
        minConfidenceScore: 80,
        allowedApproverGroup: null,
        updatedAt: now,
      });
    }

    return env;
  }

  async updateEnvironment(
    envId: string,
    patch: UpdateEnvironmentInput
  ): Promise<Environment | null> {
    const env = this.environments.find((e) => e.id === envId);
    if (!env) return null;
    if (
      patch.slug &&
      this.environments.some((e) => e.id !== envId && e.slug === patch.slug)
    ) {
      throw new ControlPlaneError(
        409,
        `Environment slug "${patch.slug}" is already in use`
      );
    }
    Object.assign(env, patch);
    return { ...env };
  }

  async listConnectorConfigs(envId: string): Promise<StoredConnectorConfig[]> {
    return this.connectorConfigs.filter((c) => c.environmentId === envId);
  }

  async findConnectorConfig(
    envId: string,
    connectorType: ConnectorType
  ): Promise<StoredConnectorConfig | null> {
    return (
      this.connectorConfigs.find(
        (c) =>
          c.environmentId === envId && c.connectorType === connectorType
      ) ?? null
    );
  }

  async upsertConnectorConfig(
    envId: string,
    connectorType: ConnectorType,
    data: UpsertConnectorConfigInput
  ): Promise<StoredConnectorConfig> {
    const now = new Date().toISOString();
    const existingIdx = this.connectorConfigs.findIndex(
      (c) => c.environmentId === envId && c.connectorType === connectorType
    );

    const record: StoredConnectorConfig = {
      id:
        existingIdx >= 0
          ? this.connectorConfigs[existingIdx]!.id
          : crypto.randomUUID(),
      environmentId: envId,
      connectorType,
      enabled: data.enabled,
      webhookSecretEncrypted: data.webhookSecretEncrypted,
      credentials: data.credentials,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      this.connectorConfigs[existingIdx] = record;
    } else {
      this.connectorConfigs.push(record);
    }
    return record;
  }

  async getConnectorDeliveryStats(
    envId: string,
    authErrorSinceIso: string
  ): Promise<Map<string, ConnectorDeliveryStats>> {
    const sinceMs = Date.parse(authErrorSinceIso);
    const stats = new Map<string, ConnectorDeliveryStats>();

    for (const d of this.deliveries) {
      if (d.environmentId !== envId) continue;
      const entry = stats.get(d.source) ?? {
        lastEventAt: null,
        recentAuthErrorCount: 0,
      };
      if (
        !entry.lastEventAt ||
        Date.parse(d.createdAt) > Date.parse(entry.lastEventAt)
      ) {
        entry.lastEventAt = d.createdAt;
      }
      if (d.status === "invalid_hmac" && Date.parse(d.createdAt) >= sinceMs) {
        entry.recentAuthErrorCount += 1;
      }
      stats.set(d.source, entry);
    }

    return stats;
  }

  async listServiceAliases(envId: string): Promise<ServiceAliasItem[]> {
    return this.serviceAliases.filter((a) => a.environmentId === envId);
  }

  async createServiceAlias(input: {
    environmentId: string;
    source: string;
    externalName: string;
    canonicalService: string;
  }): Promise<ServiceAliasItem> {
    const dup = this.serviceAliases.some(
      (a) =>
        a.environmentId === input.environmentId &&
        a.source === input.source &&
        a.externalName === input.externalName
    );
    if (dup) {
      throw new ControlPlaneError(
        409,
        `Alias for (${input.source}, "${input.externalName}") already exists in this environment`
      );
    }
    const item: ServiceAliasItem = { id: crypto.randomUUID(), ...input };
    this.serviceAliases.push(item);
    return item;
  }

  async deleteServiceAlias(envId: string, aliasId: string): Promise<boolean> {
    const idx = this.serviceAliases.findIndex(
      (a) => a.environmentId === envId && a.id === aliasId
    );
    if (idx < 0) return false;
    this.serviceAliases.splice(idx, 1);
    return true;
  }

  async listWebhookDeliveries(
    envId: string,
    filters: DeliveryFilter
  ): Promise<WebhookDeliveryItem[]> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
    return this.deliveries
      .filter((d) => {
        if (d.environmentId !== envId) return false;
        if (filters.source && d.source !== filters.source) return false;
        if (filters.eventType && d.eventType !== filters.eventType) return false;
        if (filters.status && d.status !== filters.status) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit);
  }

  async listActionPolicies(envId: string): Promise<ActionPolicy[]> {
    return this.actionPolicies.filter((p) => p.environmentId === envId);
  }

  async upsertActionPolicies(
    envId: string,
    updates: PolicyUpdateItem[]
  ): Promise<ActionPolicy[]> {
    const now = new Date().toISOString();
    for (const item of updates) {
      const idx = this.actionPolicies.findIndex(
        (p) =>
          p.environmentId === envId &&
          p.connectorType === item.connectorType &&
          p.actionName === item.actionName
      );
      const record: ActionPolicy = {
        id:
          idx >= 0 ? this.actionPolicies[idx]!.id : crypto.randomUUID(),
        environmentId: envId,
        connectorType: item.connectorType,
        actionName: item.actionName,
        mode: item.mode,
        minConfidenceScore: item.minConfidenceScore,
        allowedApproverGroup: item.allowedApproverGroup,
        updatedAt: now,
      };
      if (idx >= 0) {
        this.actionPolicies[idx] = record;
      } else {
        this.actionPolicies.push(record);
      }
    }
    return this.listActionPolicies(envId);
  }
}
