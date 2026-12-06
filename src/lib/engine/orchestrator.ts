import type { AdapterRegistry } from "@/lib/adapters/registry";
import type { SlackNotifier } from "@/lib/adapters/slack";
import {
  CONNECTOR_TYPES,
  type ChangeEvent,
  type ConnectorType,
  type Environment,
  type Incident,
  type SymptomEvent,
} from "@/lib/adapters/types";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import {
  evaluateRemediationPolicy,
  type PolicyDecision,
} from "@/lib/engine/policy";
import {
  DEFAULT_CORRELATION_WINDOW_MINUTES,
  rankSuspects,
} from "@/lib/engine/ranker";
import {
  executeRollback,
  type ExecuteRollbackResult,
} from "@/lib/engine/rollback-runner";
import type { KeelRepository } from "@/lib/ingest/repository";
import type { HealthCheckScheduler } from "@/lib/queue/health-check";

export interface OrchestratorDeps {
  repository: KeelRepository;
  registry: AdapterRegistry;
  guardrailStore: GuardrailStore;
  healthCheckScheduler: HealthCheckScheduler;
  slackNotifier?: SlackNotifier;
  encryptionKey?: string;
  nowMs?: number;
  healthCheckDelayMs?: number;
}

export interface OrchestrationResult {
  incident: Incident;
  topSuspect: ChangeEvent | null;
  policyDecision: PolicyDecision | null;
  rollback: ExecuteRollbackResult | null;
}

function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value);
}

/**
 * End-to-end incident correlation, policy evaluation, and optional auto-heal
 * execution triggered when a P0/P1 SymptomEvent is persisted.
 */
export async function handleSevereSymptom(
  environment: Environment,
  symptom: SymptomEvent,
  deps: OrchestratorDeps
): Promise<OrchestrationResult> {
  const symptomMs = Date.parse(symptom.timestamp);
  const nowMs = deps.nowMs ?? (Number.isNaN(symptomMs) ? Date.now() : symptomMs);
  const fromIso = new Date(
    (Number.isNaN(symptomMs) ? nowMs : symptomMs) -
      DEFAULT_CORRELATION_WINDOW_MINUTES * 60_000
  ).toISOString();

  const candidates = await deps.repository.findRecentChangeEvents(
    environment.id,
    fromIso,
    symptom.timestamp
  );

  const rankedSuspects = rankSuspects(symptom, candidates);

  const incident = await deps.repository.createIncident({
    environmentId: environment.id,
    symptomEventId: symptom.id,
    rankedSuspects,
    verificationStatus: "skipped",
  });

  const topRanked = rankedSuspects[0];
  if (!topRanked) {
    if (deps.slackNotifier) {
      const { threadTs } = await deps.slackNotifier.postIncidentCard({
        environment,
        symptom,
        incident,
        topSuspect: null,
        topScore: null,
        topReasons: [],
        policyDecision: null,
        rollback: null,
      });
      if (threadTs) {
        await deps.repository.updateIncident(environment.id, incident.id, {
          slackThreadTs: threadTs,
        });
      }
    }
    return {
      incident:
        (await deps.repository.findIncidentById(environment.id, incident.id)) ??
        incident,
      topSuspect: null,
      policyDecision: null,
      rollback: null,
    };
  }

  const topSuspect =
    candidates.find((c) => c.id === topRanked.changeEventId) ?? null;
  if (!topSuspect) {
    return {
      incident,
      topSuspect: null,
      policyDecision: null,
      rollback: null,
    };
  }

  const policy =
    topSuspect.rollbackAction && isConnectorType(topSuspect.source)
      ? await deps.repository.findActionPolicy(
          environment.id,
          topSuspect.source,
          topSuspect.rollbackAction
        )
      : null;

  const policyDecision = await evaluateRemediationPolicy(
    {
      environment,
      change: topSuspect,
      suspectScore: topRanked.score,
      policy,
      nowMs,
    },
    deps.guardrailStore
  );

  let rollback: ExecuteRollbackResult | null = null;
  if (policyDecision.shouldAutoHeal) {
    rollback = await executeRollback(
      {
        environment,
        incidentId: incident.id,
        change: topSuspect,
        modeUsed: "auto_heal",
        triggeredBy: "auto_heal",
        nowMs,
        healthCheckDelayMs: deps.healthCheckDelayMs,
      },
      deps
    );
  }

  let updatedIncident =
    (await deps.repository.findIncidentById(environment.id, incident.id)) ??
    incident;

  if (deps.slackNotifier && policyDecision.shouldNotify) {
    const { threadTs } = await deps.slackNotifier.postIncidentCard({
      environment,
      symptom,
      incident: updatedIncident,
      topSuspect,
      topScore: topRanked.score,
      topReasons: topRanked.reasons,
      policyDecision,
      rollback,
    });
    if (threadTs) {
      updatedIncident =
        (await deps.repository.updateIncident(environment.id, incident.id, {
          slackThreadTs: threadTs,
        })) ?? updatedIncident;
    }
  }

  return {
    incident: updatedIncident,
    topSuspect,
    policyDecision,
    rollback,
  };
}
