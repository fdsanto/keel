import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import { db, type KeelDb } from "@/db";
import {
  actionPolicies,
  connectorConfigs,
  environments,
  serviceAliases,
  webhookDeliveryLogs,
  type ActionPolicyRow,
  type ConnectorConfigRow,
  type EnvironmentRow,
  type ServiceAliasRow,
  type WebhookDeliveryLogRow,
} from "@/db/schema";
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

function mapEnvironment(row: EnvironmentRow): Environment {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    slackChannelId: row.slackChannelId,
    autoHealPaused: row.autoHealPaused,
    rateLimitMaxRollbacks: row.rateLimitMaxRollbacks,
    rateLimitWindowMinutes: row.rateLimitWindowMinutes,
    cooldownOnHealthCheckFailure: row.cooldownOnHealthCheckFailure,
    cooldownMinutes: row.cooldownMinutes,
    createdAt: row.createdAt.toISOString(),
  };
}

function mapConnectorConfig(row: ConnectorConfigRow): StoredConnectorConfig {
  return {
    id: row.id,
    environmentId: row.environmentId,
    connectorType: row.connectorType,
    enabled: row.enabled,
    webhookSecretEncrypted: row.webhookSecret,
    credentials: row.credentials,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapAlias(row: ServiceAliasRow): ServiceAliasItem {
  return {
    id: row.id,
    environmentId: row.environmentId,
    source: row.source,
    externalName: row.externalName,
    canonicalService: row.canonicalService,
  };
}

function mapDelivery(row: WebhookDeliveryLogRow): WebhookDeliveryItem {
  return {
    id: row.id,
    environmentId: row.environmentId,
    source: row.source,
    eventType: row.eventType,
    status: row.status,
    httpStatus: row.httpStatus,
    externalId: row.externalId,
    resolvedService: row.resolvedService,
    summary: row.summary,
    rawPayload: row.rawPayload,
    normalizedEvent: row.normalizedEvent,
    createdAt: row.createdAt.toISOString(),
  };
}

function mapPolicy(row: ActionPolicyRow): ActionPolicy {
  return {
    id: row.id,
    environmentId: row.environmentId,
    connectorType: row.connectorType,
    actionName: row.actionName,
    mode: row.mode,
    minConfidenceScore: row.minConfidenceScore,
    allowedApproverGroup: row.allowedApproverGroup,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: string; cause?: { code?: string } };
  return record.code === "23505" || record.cause?.code === "23505";
}

export class DrizzleControlPlaneStore implements ControlPlaneStore {
  constructor(private readonly database: KeelDb = db) {}

  async listEnvironments(): Promise<Environment[]> {
    const rows = await this.database
      .select()
      .from(environments)
      .orderBy(asc(environments.createdAt));
    return rows.map(mapEnvironment);
  }

  async findEnvironmentById(envId: string): Promise<Environment | null> {
    const [row] = await this.database
      .select()
      .from(environments)
      .where(eq(environments.id, envId))
      .limit(1);
    return row ? mapEnvironment(row) : null;
  }

  async findEnvironmentBySlug(slug: string): Promise<Environment | null> {
    const [row] = await this.database
      .select()
      .from(environments)
      .where(eq(environments.slug, slug))
      .limit(1);
    return row ? mapEnvironment(row) : null;
  }

  async createEnvironment(input: CreateEnvironmentInput): Promise<Environment> {
    try {
      const [created] = await this.database
        .insert(environments)
        .values({
          name: input.name,
          slug: input.slug,
          slackChannelId: input.slackChannelId,
          autoHealPaused: false,
        })
        .returning();

      if (!created) {
        throw new Error("Failed to insert environment");
      }

      // Architectural Rule 3: default all new policies to notify_only
      const catalogActions = listAllCatalogActions();
      if (catalogActions.length > 0) {
        await this.database
          .insert(actionPolicies)
          .values(
            catalogActions.map((item) => ({
              environmentId: created.id,
              connectorType: item.connectorType,
              actionName: item.action.actionName,
              mode: "notify_only" as const,
              minConfidenceScore: 80,
              allowedApproverGroup: null,
            }))
          )
          .onConflictDoNothing();
      }

      return mapEnvironment(created);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ControlPlaneError(
          409,
          `Environment with slug "${input.slug}" already exists`
        );
      }
      throw error;
    }
  }

  async updateEnvironment(
    envId: string,
    patch: UpdateEnvironmentInput
  ): Promise<Environment | null> {
    const updateValues: Partial<typeof environments.$inferInsert> = {};
    if (patch.name !== undefined) updateValues.name = patch.name;
    if (patch.slug !== undefined) updateValues.slug = patch.slug;
    if (patch.slackChannelId !== undefined) {
      updateValues.slackChannelId = patch.slackChannelId;
    }
    if (patch.autoHealPaused !== undefined) {
      updateValues.autoHealPaused = patch.autoHealPaused;
    }
    if (patch.rateLimitMaxRollbacks !== undefined) {
      updateValues.rateLimitMaxRollbacks = patch.rateLimitMaxRollbacks;
    }
    if (patch.rateLimitWindowMinutes !== undefined) {
      updateValues.rateLimitWindowMinutes = patch.rateLimitWindowMinutes;
    }
    if (patch.cooldownOnHealthCheckFailure !== undefined) {
      updateValues.cooldownOnHealthCheckFailure =
        patch.cooldownOnHealthCheckFailure;
    }
    if (patch.cooldownMinutes !== undefined) {
      updateValues.cooldownMinutes = patch.cooldownMinutes;
    }

    try {
      const [row] = await this.database
        .update(environments)
        .set(updateValues)
        .where(eq(environments.id, envId))
        .returning();
      return row ? mapEnvironment(row) : null;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ControlPlaneError(
          409,
          `Environment slug "${patch.slug ?? ""}" is already in use`
        );
      }
      throw error;
    }
  }

  async listConnectorConfigs(envId: string): Promise<StoredConnectorConfig[]> {
    const rows = await this.database
      .select()
      .from(connectorConfigs)
      .where(eq(connectorConfigs.environmentId, envId));
    return rows.map(mapConnectorConfig);
  }

  async findConnectorConfig(
    envId: string,
    connectorType: ConnectorType
  ): Promise<StoredConnectorConfig | null> {
    const [row] = await this.database
      .select()
      .from(connectorConfigs)
      .where(
        and(
          eq(connectorConfigs.environmentId, envId),
          eq(connectorConfigs.connectorType, connectorType)
        )
      )
      .limit(1);
    return row ? mapConnectorConfig(row) : null;
  }

  async upsertConnectorConfig(
    envId: string,
    connectorType: ConnectorType,
    data: UpsertConnectorConfigInput
  ): Promise<StoredConnectorConfig> {
    const now = new Date();
    const [row] = await this.database
      .insert(connectorConfigs)
      .values({
        environmentId: envId,
        connectorType,
        enabled: data.enabled,
        webhookSecret: data.webhookSecretEncrypted,
        credentials: data.credentials,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [connectorConfigs.environmentId, connectorConfigs.connectorType],
        set: {
          enabled: data.enabled,
          webhookSecret: data.webhookSecretEncrypted,
          credentials: data.credentials,
          updatedAt: now,
        },
      })
      .returning();

    if (!row) {
      throw new Error("Failed to upsert connector config");
    }
    return mapConnectorConfig(row);
  }

  async getConnectorDeliveryStats(
    envId: string,
    authErrorSinceIso: string
  ): Promise<Map<string, ConnectorDeliveryStats>> {
    const stats = new Map<string, ConnectorDeliveryStats>();

    const lastEvents = await this.database
      .select({
        source: webhookDeliveryLogs.source,
        lastEventAt: sql<Date | null>`max(${webhookDeliveryLogs.createdAt})`,
      })
      .from(webhookDeliveryLogs)
      .where(eq(webhookDeliveryLogs.environmentId, envId))
      .groupBy(webhookDeliveryLogs.source);

    for (const row of lastEvents) {
      stats.set(row.source, {
        lastEventAt: row.lastEventAt
          ? new Date(row.lastEventAt).toISOString()
          : null,
        recentAuthErrorCount: 0,
      });
    }

    const authErrors = await this.database
      .select({
        source: webhookDeliveryLogs.source,
        count: sql<number>`count(*)::int`,
      })
      .from(webhookDeliveryLogs)
      .where(
        and(
          eq(webhookDeliveryLogs.environmentId, envId),
          eq(webhookDeliveryLogs.status, "invalid_hmac"),
          gte(webhookDeliveryLogs.createdAt, new Date(authErrorSinceIso))
        )
      )
      .groupBy(webhookDeliveryLogs.source);

    for (const row of authErrors) {
      const existing = stats.get(row.source) ?? {
        lastEventAt: null,
        recentAuthErrorCount: 0,
      };
      existing.recentAuthErrorCount = Number(row.count) || 0;
      stats.set(row.source, existing);
    }

    return stats;
  }

  async listServiceAliases(envId: string): Promise<ServiceAliasItem[]> {
    const rows = await this.database
      .select()
      .from(serviceAliases)
      .where(eq(serviceAliases.environmentId, envId))
      .orderBy(asc(serviceAliases.source), asc(serviceAliases.externalName));
    return rows.map(mapAlias);
  }

  async createServiceAlias(input: {
    environmentId: string;
    source: string;
    externalName: string;
    canonicalService: string;
  }): Promise<ServiceAliasItem> {
    try {
      const [row] = await this.database
        .insert(serviceAliases)
        .values(input)
        .returning();
      if (!row) {
        throw new Error("Failed to insert service alias");
      }
      return mapAlias(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ControlPlaneError(
          409,
          `Alias for (${input.source}, "${input.externalName}") already exists in this environment`
        );
      }
      throw error;
    }
  }

  async deleteServiceAlias(envId: string, aliasId: string): Promise<boolean> {
    const deleted = await this.database
      .delete(serviceAliases)
      .where(
        and(
          eq(serviceAliases.environmentId, envId),
          eq(serviceAliases.id, aliasId)
        )
      )
      .returning({ id: serviceAliases.id });
    return deleted.length > 0;
  }

  async listWebhookDeliveries(
    envId: string,
    filters: DeliveryFilter
  ): Promise<WebhookDeliveryItem[]> {
    const conditions = [eq(webhookDeliveryLogs.environmentId, envId)];
    if (filters.source) {
      conditions.push(eq(webhookDeliveryLogs.source, filters.source));
    }
    if (filters.eventType) {
      conditions.push(eq(webhookDeliveryLogs.eventType, filters.eventType));
    }
    if (filters.status) {
      conditions.push(eq(webhookDeliveryLogs.status, filters.status));
    }

    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
    const rows = await this.database
      .select()
      .from(webhookDeliveryLogs)
      .where(and(...conditions))
      .orderBy(desc(webhookDeliveryLogs.createdAt))
      .limit(limit);

    return rows.map(mapDelivery);
  }

  async listActionPolicies(envId: string): Promise<ActionPolicy[]> {
    const rows = await this.database
      .select()
      .from(actionPolicies)
      .where(eq(actionPolicies.environmentId, envId));
    return rows.map(mapPolicy);
  }

  async upsertActionPolicies(
    envId: string,
    updates: PolicyUpdateItem[]
  ): Promise<ActionPolicy[]> {
    const now = new Date();
    for (const item of updates) {
      await this.database
        .insert(actionPolicies)
        .values({
          environmentId: envId,
          connectorType: item.connectorType,
          actionName: item.actionName,
          mode: item.mode,
          minConfidenceScore: item.minConfidenceScore,
          allowedApproverGroup: item.allowedApproverGroup,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            actionPolicies.environmentId,
            actionPolicies.connectorType,
            actionPolicies.actionName,
          ],
          set: {
            mode: item.mode,
            minConfidenceScore: item.minConfidenceScore,
            allowedApproverGroup: item.allowedApproverGroup,
            updatedAt: now,
          },
        });
    }
    return this.listActionPolicies(envId);
  }
}
