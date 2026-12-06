import { and, eq, gt, gte, inArray, lte } from "drizzle-orm";
import { db, type KeelDb } from "@/db";
import {
  actionPolicies,
  changeEvents,
  connectorConfigs,
  environments,
  incidents,
  rollbackExecutions,
  serviceAliases,
  symptomEvents,
  webhookDeliveryLogs,
  type ActionPolicyRow,
  type ChangeEventRow,
  type ConnectorConfigRow,
  type EnvironmentRow,
  type IncidentRow,
  type RollbackExecutionRow,
  type SymptomEventRow,
} from "@/db/schema";
import type {
  ActionPolicy,
  ChangeEvent,
  ConnectorType,
  Environment,
  Incident,
  RankedSuspect,
  SymptomEvent,
  VerificationStatus,
} from "@/lib/adapters/types";
import type {
  CreateRollbackExecutionInput,
  KeelRepository,
  RollbackExecutionRecord,
  StoredConnectorConfig,
  WebhookDeliveryLogInput,
} from "./repository";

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

function mapActionPolicy(row: ActionPolicyRow): ActionPolicy {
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

function mapChangeEvent(row: ChangeEventRow): ChangeEvent {
  return {
    id: row.id,
    environmentId: row.environmentId,
    externalId: row.externalId,
    source: row.source,
    timestamp: row.timestamp.toISOString(),
    service: row.service,
    tenantId: row.tenantId,
    changeType: row.changeType,
    summary: row.summary,
    diff: row.diff,
    reversible: row.reversible,
    stateful: row.stateful,
    rollbackAction: row.rollbackAction,
    rollbackPayload: row.rollbackPayload,
  };
}

function mapSymptomEvent(row: SymptomEventRow): SymptomEvent {
  return {
    id: row.id,
    environmentId: row.environmentId,
    externalId: row.externalId,
    source: row.source,
    timestamp: row.timestamp.toISOString(),
    severity: row.severity,
    service: row.service,
    tenantId: row.tenantId,
    title: row.title,
    errorRate: row.errorRate,
    rawUrl: row.rawUrl,
    metadata: row.metadata,
  };
}

function mapIncident(row: IncidentRow): Incident {
  return {
    id: row.id,
    environmentId: row.environmentId,
    symptomEventId: row.symptomEventId,
    status: row.status,
    rankedSuspects: row.rankedSuspects,
    verificationStatus: row.verificationStatus,
    slackThreadTs: row.slackThreadTs,
    executedRollbackId: row.executedRollbackId,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
  };
}

function mapRollbackExecution(
  row: RollbackExecutionRow
): RollbackExecutionRecord {
  return {
    id: row.id,
    environmentId: row.environmentId,
    incidentId: row.incidentId,
    changeEventId: row.changeEventId,
    connectorType: row.connectorType,
    actionName: row.actionName,
    modeUsed: row.modeUsed,
    triggeredBy: row.triggeredBy,
    status: row.status,
    message: row.message,
    externalUrl: row.externalUrl,
    healthCheckStatus: row.healthCheckStatus,
    createdAt: row.createdAt.toISOString(),
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
  };
}

export class DrizzleKeelRepository implements KeelRepository {
  constructor(private readonly database: KeelDb = db) {}

  async findEnvironmentBySlug(slug: string): Promise<Environment | null> {
    const [row] = await this.database
      .select()
      .from(environments)
      .where(eq(environments.slug, slug))
      .limit(1);
    return row ? mapEnvironment(row) : null;
  }

  async findEnvironmentById(
    environmentId: string
  ): Promise<Environment | null> {
    const [row] = await this.database
      .select()
      .from(environments)
      .where(eq(environments.id, environmentId))
      .limit(1);
    return row ? mapEnvironment(row) : null;
  }

  async findConnectorConfig(
    environmentId: string,
    connectorType: ConnectorType
  ): Promise<StoredConnectorConfig | null> {
    const [row] = await this.database
      .select()
      .from(connectorConfigs)
      .where(
        and(
          eq(connectorConfigs.environmentId, environmentId),
          eq(connectorConfigs.connectorType, connectorType)
        )
      )
      .limit(1);
    return row ? mapConnectorConfig(row) : null;
  }

  async resolveServiceAlias(
    environmentId: string,
    source: string,
    externalName: string
  ): Promise<string> {
    const [row] = await this.database
      .select({ canonicalService: serviceAliases.canonicalService })
      .from(serviceAliases)
      .where(
        and(
          eq(serviceAliases.environmentId, environmentId),
          eq(serviceAliases.source, source),
          eq(serviceAliases.externalName, externalName)
        )
      )
      .limit(1);
    return row?.canonicalService ?? externalName;
  }

  async insertSymptomEvent(
    event: Omit<SymptomEvent, "id">
  ): Promise<{ inserted: boolean; event: SymptomEvent | null }> {
    const [row] = await this.database
      .insert(symptomEvents)
      .values({
        environmentId: event.environmentId,
        externalId: event.externalId,
        source: event.source,
        timestamp: new Date(event.timestamp),
        severity: event.severity,
        service: event.service,
        tenantId: event.tenantId,
        title: event.title,
        errorRate: event.errorRate,
        rawUrl: event.rawUrl,
        metadata: event.metadata,
      })
      .onConflictDoNothing({
        target: [
          symptomEvents.environmentId,
          symptomEvents.source,
          symptomEvents.externalId,
        ],
      })
      .returning();

    if (!row) {
      return { inserted: false, event: null };
    }
    return { inserted: true, event: mapSymptomEvent(row) };
  }

  async insertChangeEvent(
    event: Omit<ChangeEvent, "id">
  ): Promise<{ inserted: boolean; event: ChangeEvent | null }> {
    const [row] = await this.database
      .insert(changeEvents)
      .values({
        environmentId: event.environmentId,
        externalId: event.externalId,
        source: event.source,
        timestamp: new Date(event.timestamp),
        service: event.service,
        tenantId: event.tenantId,
        changeType: event.changeType,
        summary: event.summary,
        diff: event.diff,
        reversible: event.reversible,
        stateful: event.stateful,
        rollbackAction: event.rollbackAction,
        rollbackPayload: event.rollbackPayload,
      })
      .onConflictDoNothing({
        target: [
          changeEvents.environmentId,
          changeEvents.source,
          changeEvents.externalId,
        ],
      })
      .returning();

    if (!row) {
      return { inserted: false, event: null };
    }
    return { inserted: true, event: mapChangeEvent(row) };
  }

  async logWebhookDelivery(entry: WebhookDeliveryLogInput): Promise<void> {
    await this.database.insert(webhookDeliveryLogs).values({
      environmentId: entry.environmentId,
      source: entry.source,
      eventType: entry.eventType,
      status: entry.status,
      httpStatus: entry.httpStatus,
      externalId: entry.externalId ?? null,
      resolvedService: entry.resolvedService ?? null,
      summary: entry.summary ?? null,
      rawPayload: entry.rawPayload ?? null,
      normalizedEvent: entry.normalizedEvent ?? null,
    });
  }

  async findRecentChangeEvents(
    environmentId: string,
    fromIso: string,
    toIso: string
  ): Promise<ChangeEvent[]> {
    const rows = await this.database
      .select()
      .from(changeEvents)
      .where(
        and(
          eq(changeEvents.environmentId, environmentId),
          gte(changeEvents.timestamp, new Date(fromIso)),
          lte(changeEvents.timestamp, new Date(toIso))
        )
      );
    return rows.map(mapChangeEvent);
  }

  async findChangeEventById(
    environmentId: string,
    changeEventId: string
  ): Promise<ChangeEvent | null> {
    const [row] = await this.database
      .select()
      .from(changeEvents)
      .where(
        and(
          eq(changeEvents.environmentId, environmentId),
          eq(changeEvents.id, changeEventId)
        )
      )
      .limit(1);
    return row ? mapChangeEvent(row) : null;
  }

  async findActionPolicy(
    environmentId: string,
    connectorType: ConnectorType,
    actionName: string
  ): Promise<ActionPolicy | null> {
    const [row] = await this.database
      .select()
      .from(actionPolicies)
      .where(
        and(
          eq(actionPolicies.environmentId, environmentId),
          eq(actionPolicies.connectorType, connectorType),
          eq(actionPolicies.actionName, actionName)
        )
      )
      .limit(1);
    return row ? mapActionPolicy(row) : null;
  }

  async createIncident(input: {
    environmentId: string;
    symptomEventId: string;
    rankedSuspects: RankedSuspect[];
    verificationStatus?: VerificationStatus;
  }): Promise<Incident> {
    const [row] = await this.database
      .insert(incidents)
      .values({
        environmentId: input.environmentId,
        symptomEventId: input.symptomEventId,
        status: "open",
        rankedSuspects: input.rankedSuspects,
        verificationStatus: input.verificationStatus ?? "skipped",
      })
      .returning();

    if (!row) {
      throw new Error("Failed to insert incident row");
    }
    return mapIncident(row);
  }

  async findIncidentById(
    environmentId: string,
    incidentId: string
  ): Promise<Incident | null> {
    const [row] = await this.database
      .select()
      .from(incidents)
      .where(
        and(
          eq(incidents.environmentId, environmentId),
          eq(incidents.id, incidentId)
        )
      )
      .limit(1);
    return row ? mapIncident(row) : null;
  }

  async updateIncident(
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
  ): Promise<Incident | null> {
    const updateValues: Partial<typeof incidents.$inferInsert> = {};
    if (patch.status !== undefined) updateValues.status = patch.status;
    if (patch.executedRollbackId !== undefined) {
      updateValues.executedRollbackId = patch.executedRollbackId;
    }
    if (patch.resolvedAt !== undefined) {
      updateValues.resolvedAt = patch.resolvedAt
        ? new Date(patch.resolvedAt)
        : null;
    }
    if (patch.slackThreadTs !== undefined) {
      updateValues.slackThreadTs = patch.slackThreadTs;
    }
    if (patch.verificationStatus !== undefined) {
      updateValues.verificationStatus = patch.verificationStatus;
    }

    const [row] = await this.database
      .update(incidents)
      .set(updateValues)
      .where(
        and(
          eq(incidents.environmentId, environmentId),
          eq(incidents.id, incidentId)
        )
      )
      .returning();

    return row ? mapIncident(row) : null;
  }

  async createRollbackExecution(
    input: CreateRollbackExecutionInput
  ): Promise<RollbackExecutionRecord> {
    const [row] = await this.database
      .insert(rollbackExecutions)
      .values({
        environmentId: input.environmentId,
        incidentId: input.incidentId,
        changeEventId: input.changeEventId,
        connectorType: input.connectorType,
        actionName: input.actionName,
        modeUsed: input.modeUsed,
        triggeredBy: input.triggeredBy,
        status: input.status ?? "pending",
        message: input.message ?? null,
        externalUrl: input.externalUrl ?? null,
        healthCheckStatus: "pending",
      })
      .returning();

    if (!row) {
      throw new Error("Failed to insert rollback execution row");
    }
    return mapRollbackExecution(row);
  }

  async findRollbackExecutionById(
    environmentId: string,
    rollbackExecutionId: string
  ): Promise<RollbackExecutionRecord | null> {
    const [row] = await this.database
      .select()
      .from(rollbackExecutions)
      .where(
        and(
          eq(rollbackExecutions.environmentId, environmentId),
          eq(rollbackExecutions.id, rollbackExecutionId)
        )
      )
      .limit(1);
    return row ? mapRollbackExecution(row) : null;
  }

  async updateRollbackExecution(
    environmentId: string,
    rollbackExecutionId: string,
    patch: Partial<
      Pick<
        RollbackExecutionRecord,
        "status" | "message" | "externalUrl" | "healthCheckStatus" | "verifiedAt"
      >
    >
  ): Promise<RollbackExecutionRecord | null> {
    const updateValues: Partial<typeof rollbackExecutions.$inferInsert> = {};
    if (patch.status !== undefined) updateValues.status = patch.status;
    if (patch.message !== undefined) updateValues.message = patch.message;
    if (patch.externalUrl !== undefined) {
      updateValues.externalUrl = patch.externalUrl;
    }
    if (patch.healthCheckStatus !== undefined) {
      updateValues.healthCheckStatus = patch.healthCheckStatus;
    }
    if (patch.verifiedAt !== undefined) {
      updateValues.verifiedAt = patch.verifiedAt
        ? new Date(patch.verifiedAt)
        : null;
    }

    const [row] = await this.database
      .update(rollbackExecutions)
      .set(updateValues)
      .where(
        and(
          eq(rollbackExecutions.environmentId, environmentId),
          eq(rollbackExecutions.id, rollbackExecutionId)
        )
      )
      .returning();

    return row ? mapRollbackExecution(row) : null;
  }

  async hasNewSevereSymptomSince(
    environmentId: string,
    service: string,
    sinceIso: string
  ): Promise<boolean> {
    const rows = await this.database
      .select({ id: symptomEvents.id })
      .from(symptomEvents)
      .where(
        and(
          eq(symptomEvents.environmentId, environmentId),
          eq(symptomEvents.service, service),
          inArray(symptomEvents.severity, ["p0", "p1"]),
          gt(symptomEvents.timestamp, new Date(sinceIso))
        )
      )
      .limit(1);
    return rows.length > 0;
  }
}
