import { and, desc, eq, inArray } from "drizzle-orm";
import { db, type KeelDb } from "@/db";
import {
  actionPolicies,
  changeEvents,
  environments,
  incidents,
  rollbackExecutions,
  symptomEvents,
} from "@/db/schema";
import type { AdapterRegistry } from "@/lib/adapters/registry";
import {
  CONNECTOR_TYPES,
  type ActionPolicy,
  type ChangeEvent,
  type ConnectorType,
  type Environment,
  type Incident,
  type SymptomEvent,
} from "@/lib/adapters/types";
import { ControlPlaneError } from "@/lib/control-plane/types";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import { evaluateRemediationPolicy } from "@/lib/engine/policy";
import {
  executeRollback,
  type ExecuteRollbackResult,
} from "@/lib/engine/rollback-runner";
import type {
  KeelRepository,
  RollbackExecutionRecord,
} from "@/lib/ingest/repository";
import type { HealthCheckScheduler } from "@/lib/queue/health-check";
import type {
  EnrichedIncident,
  EnvironmentTimelineData,
  TimelineFeedEntry,
} from "./types";

function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value);
}

/**
 * Reads an environment's active/recent incidents, enriched suspect rankings,
 * rollback audit log, and interleaved chronological feed.
 */
export async function getEnvironmentTimeline(
  environmentId: string,
  guardrailStore: GuardrailStore,
  database: KeelDb = db
): Promise<EnvironmentTimelineData> {
  const [envRow] = await database
    .select()
    .from(environments)
    .where(eq(environments.id, environmentId))
    .limit(1);

  if (!envRow) {
    throw new ControlPlaneError(404, `Environment "${environmentId}" not found`);
  }

  const environment: Environment = {
    id: envRow.id,
    name: envRow.name,
    slug: envRow.slug,
    slackChannelId: envRow.slackChannelId,
    autoHealPaused: envRow.autoHealPaused,
    rateLimitMaxRollbacks: envRow.rateLimitMaxRollbacks,
    rateLimitWindowMinutes: envRow.rateLimitWindowMinutes,
    cooldownOnHealthCheckFailure: envRow.cooldownOnHealthCheckFailure,
    cooldownMinutes: envRow.cooldownMinutes,
    createdAt: envRow.createdAt.toISOString(),
  };

  const [incidentRows, symptomRows, changeRows, rollbackRows, policyRows] =
    await Promise.all([
      database
        .select()
        .from(incidents)
        .where(eq(incidents.environmentId, environmentId))
        .orderBy(desc(incidents.createdAt))
        .limit(30),
      database
        .select()
        .from(symptomEvents)
        .where(eq(symptomEvents.environmentId, environmentId))
        .orderBy(desc(symptomEvents.timestamp))
        .limit(60),
      database
        .select()
        .from(changeEvents)
        .where(eq(changeEvents.environmentId, environmentId))
        .orderBy(desc(changeEvents.timestamp))
        .limit(80),
      database
        .select()
        .from(rollbackExecutions)
        .where(eq(rollbackExecutions.environmentId, environmentId))
        .orderBy(desc(rollbackExecutions.createdAt))
        .limit(50),
      database
        .select()
        .from(actionPolicies)
        .where(eq(actionPolicies.environmentId, environmentId)),
    ]);

  const symptomMap = new Map<string, SymptomEvent>();
  for (const row of symptomRows) {
    symptomMap.set(row.id, {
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
    });
  }

  const changeMap = new Map<string, ChangeEvent>();
  for (const row of changeRows) {
    changeMap.set(row.id, {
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
    });
  }

  // Fetch any symptom or suspect change referenced by incidents outside the top-N feed
  const missingSymptomIds = incidentRows
    .map((i) => i.symptomEventId)
    .filter((id) => !symptomMap.has(id));
  if (missingSymptomIds.length > 0) {
    const extraSymptoms = await database
      .select()
      .from(symptomEvents)
      .where(
        and(
          eq(symptomEvents.environmentId, environmentId),
          inArray(symptomEvents.id, missingSymptomIds)
        )
      );
    for (const row of extraSymptoms) {
      symptomMap.set(row.id, {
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
      });
    }
  }

  const missingChangeIds = incidentRows
    .flatMap((i) => i.rankedSuspects.map((s) => s.changeEventId))
    .filter((id) => !changeMap.has(id));
  if (missingChangeIds.length > 0) {
    const extraChanges = await database
      .select()
      .from(changeEvents)
      .where(
        and(
          eq(changeEvents.environmentId, environmentId),
          inArray(changeEvents.id, missingChangeIds)
        )
      );
    for (const row of extraChanges) {
      changeMap.set(row.id, {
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
      });
    }
  }

  const policyMap = new Map<string, ActionPolicy>();
  for (const row of policyRows) {
    policyMap.set(`${row.connectorType}:${row.actionName}`, {
      id: row.id,
      environmentId: row.environmentId,
      connectorType: row.connectorType,
      actionName: row.actionName,
      mode: row.mode,
      minConfidenceScore: row.minConfidenceScore,
      allowedApproverGroup: row.allowedApproverGroup,
      updatedAt: row.updatedAt.toISOString(),
    });
  }

  const mappedRollbacks: RollbackExecutionRecord[] = rollbackRows.map((r) => ({
    id: r.id,
    environmentId: r.environmentId,
    incidentId: r.incidentId,
    changeEventId: r.changeEventId,
    connectorType: r.connectorType,
    actionName: r.actionName,
    modeUsed: r.modeUsed,
    triggeredBy: r.triggeredBy,
    status: r.status,
    message: r.message,
    externalUrl: r.externalUrl,
    healthCheckStatus: r.healthCheckStatus,
    createdAt: r.createdAt.toISOString(),
    verifiedAt: r.verifiedAt ? r.verifiedAt.toISOString() : null,
  }));

  const rollbacksByIncident = new Map<string, RollbackExecutionRecord[]>();
  for (const rb of mappedRollbacks) {
    const list = rollbacksByIncident.get(rb.incidentId) ?? [];
    list.push(rb);
    rollbacksByIncident.set(rb.incidentId, list);
  }

  const enrichedIncidents: EnrichedIncident[] = [];
  for (const row of incidentRows) {
    const suspects = [];
    for (const suspect of row.rankedSuspects) {
      const change = changeMap.get(suspect.changeEventId) ?? null;
      let policyPreview = null;
      if (change) {
        const policy =
          change.rollbackAction && isConnectorType(change.source)
            ? (policyMap.get(`${change.source}:${change.rollbackAction}`) ??
              null)
            : null;
        const decision = await evaluateRemediationPolicy(
          {
            environment,
            change,
            suspectScore: suspect.score,
            policy,
          },
          guardrailStore
        );
        policyPreview = {
          configuredMode: decision.configuredMode,
          effectiveMode: decision.effectiveMode,
          allowOneClickApprove: decision.allowOneClickApprove,
          canExecuteRollback: decision.canExecuteRollback,
          triggeredBreakers: decision.triggeredBreakers,
          reasons: decision.reasons,
        };
      }
      suspects.push({
        changeEventId: suspect.changeEventId,
        score: suspect.score,
        reasons: suspect.reasons,
        change,
        policyPreview,
      });
    }

    enrichedIncidents.push({
      id: row.id,
      environmentId: row.environmentId,
      symptomEventId: row.symptomEventId,
      status: row.status,
      verificationStatus: row.verificationStatus,
      slackThreadTs: row.slackThreadTs,
      executedRollbackId: row.executedRollbackId,
      createdAt: row.createdAt.toISOString(),
      resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
      symptom: symptomMap.get(row.symptomEventId) ?? null,
      suspects,
      rollbacks: rollbacksByIncident.get(row.id) ?? [],
    });
  }

  const feed: TimelineFeedEntry[] = [
    ...Array.from(symptomMap.values()).map(
      (s): TimelineFeedEntry => ({
        kind: "symptom",
        id: s.id,
        timestamp: s.timestamp,
        service: s.service,
        tenantId: s.tenantId,
        source: s.source,
        title: s.title,
        severity: s.severity,
        errorRate: s.errorRate,
        rawUrl: s.rawUrl,
      })
    ),
    ...Array.from(changeMap.values()).map(
      (c): TimelineFeedEntry => ({
        kind: "change",
        id: c.id,
        timestamp: c.timestamp,
        service: c.service,
        tenantId: c.tenantId,
        source: c.source,
        summary: c.summary,
        changeType: c.changeType,
        reversible: c.reversible,
        stateful: c.stateful,
        rollbackAction: c.rollbackAction,
      })
    ),
    ...mappedRollbacks.map(
      (r): TimelineFeedEntry => ({
        kind: "rollback",
        id: r.id,
        timestamp: r.createdAt,
        incidentId: r.incidentId,
        connectorType: r.connectorType,
        actionName: r.actionName,
        modeUsed: r.modeUsed,
        triggeredBy: r.triggeredBy,
        status: r.status,
        healthCheckStatus: r.healthCheckStatus,
        message: r.message,
        externalUrl: r.externalUrl,
      })
    ),
  ]
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, 100);

  return {
    incidents: enrichedIncidents,
    feed,
    counts: {
      open: enrichedIncidents.filter(
        (i) => i.status === "open" || i.status === "verifying"
      ).length,
      rolledBack: enrichedIncidents.filter(
        (i) => i.status === "rolled_back" || i.status === "rollback_failed"
      ).length,
      resolved: enrichedIncidents.filter((i) => i.status === "resolved").length,
      dismissed: enrichedIncidents.filter((i) => i.status === "dismissed")
        .length,
      symptoms: symptomRows.length,
      changes: changeRows.length,
      rollbacks: mappedRollbacks.length,
    },
  };
}

export interface IncidentActionDeps {
  repository: KeelRepository;
  registry: AdapterRegistry;
  guardrailStore: GuardrailStore;
  healthCheckScheduler: HealthCheckScheduler;
  encryptionKey?: string;
  nowMs?: number;
}

export async function performIncidentAction(
  params: {
    environmentId: string;
    incidentId: string;
    action: "approve_rollback" | "dismiss";
    changeEventId?: string;
    triggeredBy?: string;
  },
  deps: IncidentActionDeps
): Promise<{ incident: Incident; rollback: ExecuteRollbackResult | null }> {
  const nowMs = deps.nowMs ?? Date.now();
  const environment = await deps.repository.findEnvironmentById(
    params.environmentId
  );
  if (!environment) {
    throw new ControlPlaneError(404, "Environment not found");
  }

  const incident = await deps.repository.findIncidentById(
    environment.id,
    params.incidentId
  );
  if (!incident) {
    throw new ControlPlaneError(404, "Incident not found in environment");
  }

  if (params.action === "dismiss") {
    const updated = await deps.repository.updateIncident(
      environment.id,
      incident.id,
      {
        status: "dismissed",
        resolvedAt: new Date(nowMs).toISOString(),
      }
    );
    return { incident: updated ?? incident, rollback: null };
  }

  const targetChangeId =
    params.changeEventId ?? incident.rankedSuspects[0]?.changeEventId;
  if (!targetChangeId) {
    throw new ControlPlaneError(400, "No suspect change event to roll back");
  }

  const change = await deps.repository.findChangeEventById(
    environment.id,
    targetChangeId
  );
  if (!change) {
    throw new ControlPlaneError(404, "Target change event not found");
  }

  const policy =
    change.rollbackAction && isConnectorType(change.source)
      ? await deps.repository.findActionPolicy(
          environment.id,
          change.source,
          change.rollbackAction
        )
      : null;

  const suspectEntry = incident.rankedSuspects.find(
    (s) => s.changeEventId === change.id
  );
  const decision = await evaluateRemediationPolicy(
    {
      environment,
      change,
      suspectScore: suspectEntry?.score ?? 100,
      policy,
      nowMs,
    },
    deps.guardrailStore
  );

  if (!decision.canExecuteRollback) {
    throw new ControlPlaneError(
      400,
      `Rollback blocked by safety guardrails: ${decision.reasons.join("; ")}`
    );
  }

  if (!decision.allowOneClickApprove) {
    throw new ControlPlaneError(
      403,
      `ActionPolicy for ${change.source}/${change.rollbackAction} is "${decision.effectiveMode}". Promote it to "1-Click Approve" or "Auto-Heal" in Policies & Guardrails before executing.`
    );
  }

  const rollback = await executeRollback(
    {
      environment,
      incidentId: incident.id,
      change,
      modeUsed: "one_click",
      triggeredBy: params.triggeredBy ?? "web-ui",
      nowMs,
    },
    deps
  );

  const updated =
    (await deps.repository.findIncidentById(environment.id, incident.id)) ??
    incident;

  return { incident: updated, rollback };
}
