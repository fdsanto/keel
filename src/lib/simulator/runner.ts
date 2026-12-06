import crypto from "node:crypto";
import { AdapterRegistry } from "@/lib/adapters/registry";
import {
  CONNECTOR_TYPES,
  type ChangeEvent,
  type ConnectorType,
  type Environment,
  type Incident,
  type RollbackExecutor,
  type SymptomEvent,
} from "@/lib/adapters/types";
import { ControlPlaneError } from "@/lib/control-plane/types";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import { handleSevereSymptom } from "@/lib/engine/orchestrator";
import type { PolicyDecision } from "@/lib/engine/policy";
import type { ExecuteRollbackResult } from "@/lib/engine/rollback-runner";
import type {
  KeelRepository,
  StoredConnectorConfig,
} from "@/lib/ingest/repository";
import type { HealthCheckScheduler } from "@/lib/queue/health-check";
import type { SimulatorScenarioId } from "./scenarios";

export interface RunSimulatorResult {
  scenarioId: SimulatorScenarioId;
  environmentId: string;
  environmentSlug: string;
  dryRunRollbacks: boolean;
  injectedChangesCount: number;
  symptom: SymptomEvent;
  incident: Incident;
  topSuspect: ChangeEvent | null;
  policyDecision: PolicyDecision | null;
  rollback: ExecuteRollbackResult | null;
}

export interface RunSimulatorDeps {
  repository: KeelRepository;
  guardrailStore: GuardrailStore;
  healthCheckScheduler: HealthCheckScheduler;
  nowMs?: number;
}

export function isProductionLikeEnvironment(env: Environment): boolean {
  const slug = env.slug.trim().toLowerCase();
  const name = env.name.trim().toLowerCase();
  return (
    slug === "prod" ||
    slug === "production" ||
    name === "prod" ||
    name === "production"
  );
}

function createDryRunExecutor(connectorType: ConnectorType): RollbackExecutor {
  return {
    connectorType,
    supportedActions: [],
    async execute(actionName, rollbackPayload) {
      const target =
        rollbackPayload.flagKey ??
        rollbackPayload.setting ??
        rollbackPayload.appName ??
        "simulated-target";
      return {
        success: true,
        message: `[Simulated dry-run] Executed ${connectorType}/${actionName} on ${String(target)} (no external API called)`,
      };
    },
  };
}

/**
 * Wraps the real repository ONLY for connector-config lookups during dry-run
 * simulation so dry-run rollbacks never require real vendor API credentials
 * and never modify stored ConnectorConfig rows.
 */
function createDryRunRepositoryProxy(repo: KeelRepository): KeelRepository {
  return {
    findEnvironmentBySlug: (slug) => repo.findEnvironmentBySlug(slug),
    findEnvironmentById: (id) => repo.findEnvironmentById(id),
    async findConnectorConfig(
      environmentId,
      connectorType
    ): Promise<StoredConnectorConfig | null> {
      const real = await repo.findConnectorConfig(environmentId, connectorType);
      if (real && real.enabled) return real;
      return {
        id: `sim-dryrun-${connectorType}`,
        environmentId,
        connectorType,
        enabled: true,
        webhookSecretEncrypted: "",
        credentials: {},
        updatedAt: new Date().toISOString(),
      };
    },
    resolveServiceAlias: (envId, src, ext) =>
      repo.resolveServiceAlias(envId, src, ext),
    insertSymptomEvent: (ev) => repo.insertSymptomEvent(ev),
    insertChangeEvent: (ev) => repo.insertChangeEvent(ev),
    logWebhookDelivery: (entry) => repo.logWebhookDelivery(entry),
    findRecentChangeEvents: (envId, fromIso, toIso) =>
      repo.findRecentChangeEvents(envId, fromIso, toIso),
    findChangeEventById: (envId, id) => repo.findChangeEventById(envId, id),
    findActionPolicy: (envId, type, action) =>
      repo.findActionPolicy(envId, type, action),
    createIncident: (input) => repo.createIncident(input),
    findIncidentById: (envId, id) => repo.findIncidentById(envId, id),
    updateIncident: (envId, id, patch) => repo.updateIncident(envId, id, patch),
    createRollbackExecution: (input) =>
      repo.createRollbackExecution({
        ...input,
        triggeredBy: `simulator:${input.triggeredBy}`,
      }),
    findRollbackExecutionById: (envId, id) =>
      repo.findRollbackExecutionById(envId, id),
    updateRollbackExecution: (envId, id, patch) =>
      repo.updateRollbackExecution(envId, id, patch),
    hasNewSevereSymptomSince: (envId, service, sinceIso) =>
      repo.hasNewSevereSymptomSince(envId, service, sinceIso),
  };
}

function buildScenarioEvents(
  scenarioId: SimulatorScenarioId,
  environmentId: string,
  nowMs: number
): {
  changes: Array<Omit<ChangeEvent, "id">>;
  symptom: Omit<SymptomEvent, "id">;
} {
  const runToken = crypto.randomBytes(4).toString("hex");
  const isoAgo = (minutes: number) =>
    new Date(nowMs - minutes * 60_000).toISOString();

  if (scenarioId === "flag_vs_deploy_tiebreaker") {
    const noiseServices = ["billing", "auth", "search", "notifications"];
    const noisyChanges: Array<Omit<ChangeEvent, "id">> = Array.from(
      { length: 8 },
      (_, i) => ({
        environmentId,
        externalId: `sim-${runToken}-noise-${i}`,
        source: i % 2 === 0 ? "argocd" : "github",
        timestamp: isoAgo(2 + i * 4),
        service: noiseServices[i % noiseServices.length]!,
        tenantId: null,
        changeType: i % 2 === 0 ? "deployment" : "code_merge",
        summary: `Background ${noiseServices[i % noiseServices.length]} update #${i + 1}`,
        diff: { simulated: true },
        reversible: true,
        stateful: false,
        rollbackAction: i % 2 === 0 ? "argocd_rollback" : "create_revert_pr",
        rollbackPayload: { appName: noiseServices[i % noiseServices.length] },
      })
    );

    const recentDeploy: Omit<ChangeEvent, "id"> = {
      environmentId,
      externalId: `sim-${runToken}-deploy`,
      source: "argocd",
      timestamp: isoAgo(0),
      service: "checkout",
      tenantId: null,
      changeType: "deployment",
      summary: "ArgoCD synced checkout release v2.18.0 (12 PRs bundled)",
      diff: { revision: "v2.18.0", previousRevision: "v2.17.9" },
      reversible: true,
      stateful: false,
      rollbackAction: "argocd_rollback",
      rollbackPayload: { appName: "checkout", revision: "v2.17.9" },
    };

    const culpritFlag: Omit<ChangeEvent, "id"> = {
      environmentId,
      externalId: `sim-${runToken}-flag-culprit`,
      source: "launchdarkly",
      timestamp: isoAgo(8),
      service: "checkout",
      tenantId: null,
      changeType: "feature_flag",
      summary: "Enabled feature flag checkout-express-stripe-v3",
      diff: { before: false, after: true },
      reversible: true,
      stateful: false,
      rollbackAction: "toggle_flag_off",
      rollbackPayload: {
        projectKey: "commerce",
        environmentKey: "staging",
        flagKey: "checkout-express-stripe-v3",
        targetState: false,
      },
    };

    const symptom: Omit<SymptomEvent, "id"> = {
      environmentId,
      externalId: `sim-${runToken}-symptom`,
      source: "sentry",
      timestamp: isoAgo(0),
      severity: "p0",
      service: "checkout",
      tenantId: null,
      title: "[Simulated P0] Checkout 500 spike on /api/payments/confirm",
      errorRate: 0.44,
      rawUrl: null,
      metadata: { simulated: true, scenarioId },
    };

    return {
      changes: [...noisyChanges, recentDeploy, culpritFlag],
      symptom,
    };
  }

  if (scenarioId === "tenant_setting_culprit") {
    const noisyChanges: Array<Omit<ChangeEvent, "id">> = Array.from(
      { length: 10 },
      (_, i) => ({
        environmentId,
        externalId: `sim-${runToken}-noise-${i}`,
        source: i < 6 ? "custom_webhook" : "argocd",
        timestamp: isoAgo(1 + i * 3),
        service: i < 6 ? "checkout" : "billing",
        tenantId: i < 6 ? `tenant-other-${i + 1}` : null,
        changeType: i < 6 ? "tenant_setting" : "deployment",
        summary:
          i < 6
            ? `Updated webhook retries for tenant-other-${i + 1}`
            : `Deployed billing patch #${i}`,
        diff: { simulated: true },
        reversible: true,
        stateful: false,
        rollbackAction: i < 6 ? "revert_tenant_setting" : "argocd_rollback",
        rollbackPayload: { setting: "webhook_retries", previousValue: 3 },
      })
    );

    const culpritTenantSetting: Omit<ChangeEvent, "id"> = {
      environmentId,
      externalId: `sim-${runToken}-tenant-culprit`,
      source: "custom_webhook",
      timestamp: isoAgo(3),
      service: "checkout",
      tenantId: "tenant-enterprise-42",
      changeType: "tenant_setting",
      summary:
        "Switched tax_engine to experimental-eu-vat-v2 for tenant-enterprise-42",
      diff: { before: "v1", after: "experimental-eu-vat-v2" },
      reversible: true,
      stateful: false,
      rollbackAction: "revert_tenant_setting",
      rollbackPayload: {
        rollbackWebhookUrl: "http://localhost:4000/internal/tenant-rollback",
        setting: "tax_engine",
        body: { tenantId: "tenant-enterprise-42", taxEngine: "v1" },
      },
    };

    const symptom: Omit<SymptomEvent, "id"> = {
      environmentId,
      externalId: `sim-${runToken}-symptom`,
      source: "sentry",
      timestamp: isoAgo(0),
      severity: "p0",
      service: "checkout",
      tenantId: "tenant-enterprise-42",
      title:
        "[Simulated P0] TaxEngineNullPointerException for tenant-enterprise-42",
      errorRate: 0.68,
      rawUrl: null,
      metadata: { simulated: true, scenarioId },
    };

    return {
      changes: [...noisyChanges, culpritTenantSetting],
      symptom,
    };
  }

  // scenarioId === "stateful_hard_block"
  const noisyChanges: Array<Omit<ChangeEvent, "id">> = Array.from(
    { length: 4 },
    (_, i) => ({
      environmentId,
      externalId: `sim-${runToken}-noise-${i}`,
      source: "github",
      timestamp: isoAgo(15 + i * 8),
      service: "search",
      tenantId: null,
      changeType: "code_merge",
      summary: `Merged search ranking cleanup #${i + 1}`,
      diff: { simulated: true },
      reversible: true,
      stateful: false,
      rollbackAction: "create_revert_pr",
      rollbackPayload: { commitSha: `deadbeef${i}` },
    })
  );

  const statefulChange: Omit<ChangeEvent, "id"> = {
    environmentId,
    externalId: `sim-${runToken}-stateful-culprit`,
    source: "k8s_agent",
    timestamp: isoAgo(1),
    service: "checkout",
    tenantId: null,
    changeType: "infra",
    summary: "Executed Redis cache maintenance on checkout-redis-primary",
    diff: { command: "FLUSHDB", dbIndex: 0 },
    reversible: true,
    stateful: true,
    rollbackAction: "flush_redis_db",
    rollbackPayload: { cluster: "checkout-redis-primary", dbIndex: 0 },
  };

  const symptom: Omit<SymptomEvent, "id"> = {
    environmentId,
    externalId: `sim-${runToken}-symptom`,
    source: "sentry",
    timestamp: isoAgo(0),
    severity: "p0",
    service: "checkout",
    tenantId: null,
    title: "[Simulated P0] Checkout session cache miss storm & 503 errors",
    errorRate: 0.51,
    rawUrl: null,
    metadata: { simulated: true, scenarioId },
  };

  return {
    changes: [...noisyChanges, statefulChange],
    symptom,
  };
}

/**
 * Fires a synthetic noisy P0 scenario against a NON-PRODUCTION environment.
 * Always executes rollbacks in safe dry-run mode (never hits external vendor APIs).
 */
export async function runSimulatorScenario(
  params: {
    environmentId: string;
    scenarioId: SimulatorScenarioId;
  },
  deps: RunSimulatorDeps
): Promise<RunSimulatorResult> {
  const nowMs = deps.nowMs ?? Date.now();
  const environment = await deps.repository.findEnvironmentById(
    params.environmentId
  );
  if (!environment) {
    throw new ControlPlaneError(404, "Environment not found");
  }

  // Hard production guard: never allow simulator against Prod
  if (isProductionLikeEnvironment(environment)) {
    throw new ControlPlaneError(
      403,
      `Simulator is blocked in "${environment.name}". Switch to a non-production environment (QA or Staging).`
    );
  }

  const { changes, symptom } = buildScenarioEvents(
    params.scenarioId,
    environment.id,
    nowMs
  );

  for (const chg of changes) {
    await deps.repository.insertChangeEvent(chg);
  }

  const insertedSymptom = await deps.repository.insertSymptomEvent(symptom);
  if (!insertedSymptom.inserted || !insertedSymptom.event) {
    throw new ControlPlaneError(500, "Failed to persist simulated symptom");
  }

  const dryRunRegistry = new AdapterRegistry();
  for (const connector of CONNECTOR_TYPES) {
    dryRunRegistry.registerRollbackExecutor(createDryRunExecutor(connector));
  }

  const dryRunRepo = createDryRunRepositoryProxy(deps.repository);

  const orchestration = await handleSevereSymptom(
    environment,
    insertedSymptom.event,
    {
      repository: dryRunRepo,
      registry: dryRunRegistry,
      guardrailStore: deps.guardrailStore,
      healthCheckScheduler: deps.healthCheckScheduler,
      nowMs,
    }
  );

  return {
    scenarioId: params.scenarioId,
    environmentId: environment.id,
    environmentSlug: environment.slug,
    dryRunRollbacks: true,
    injectedChangesCount: changes.length,
    symptom: insertedSymptom.event,
    incident: orchestration.incident,
    topSuspect: orchestration.topSuspect,
    policyDecision: orchestration.policyDecision,
    rollback: orchestration.rollback,
  };
}
