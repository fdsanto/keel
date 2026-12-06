import { isActionDefaultStateful } from "@/lib/adapters/catalog";
import type { AdapterRegistry } from "@/lib/adapters/registry";
import {
  CONNECTOR_TYPES,
  type ChangeEvent,
  type ConnectorType,
  type Environment,
  type PolicyMode,
} from "@/lib/adapters/types";
import { decryptJson } from "@/lib/crypto";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import { isValidRollbackPayload } from "@/lib/engine/policy";
import {
  maybeOpenAsyncRevertPr,
  type AsyncRepoHygieneResult,
  type PostRecoveryActionSpec,
} from "@/lib/engine/two-speed";
import type {
  KeelRepository,
  RollbackExecutionRecord,
} from "@/lib/ingest/repository";
import {
  DEFAULT_HEALTH_CHECK_DELAY_MS,
  type HealthCheckScheduler,
} from "@/lib/queue/health-check";

export interface ExecuteRollbackParams {
  environment: Environment;
  incidentId: string;
  change: ChangeEvent;
  modeUsed: PolicyMode;
  triggeredBy: string;
  nowMs?: number;
  healthCheckDelayMs?: number;
}

export interface ExecuteRollbackDeps {
  repository: KeelRepository;
  registry: AdapterRegistry;
  guardrailStore: GuardrailStore;
  healthCheckScheduler: HealthCheckScheduler;
  encryptionKey?: string;
}

export interface ExecuteRollbackResult {
  executed: boolean;
  success: boolean;
  message: string;
  execution: RollbackExecutionRecord | null;
  healthCheckJobId: string | null;
  revertPr?: AsyncRepoHygieneResult | null;
}

function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value);
}

/**
 * Safely executes a rollback action via the registered vendor RollbackExecutor.
 * Re-verifies hard safety invariants (defense-in-depth) before any external call.
 */
export async function executeRollback(
  params: ExecuteRollbackParams,
  deps: ExecuteRollbackDeps
): Promise<ExecuteRollbackResult> {
  const { environment, incidentId, change, modeUsed, triggeredBy } = params;
  const nowMs = params.nowMs ?? Date.now();

  // Defense-in-depth: Hard Environment Isolation
  if (change.environmentId !== environment.id) {
    return {
      executed: false,
      success: false,
      message: "Refused rollback: change event belongs to a different environment",
      execution: null,
      healthCheckJobId: null,
    };
  }

  // Defense-in-depth: Reversible-by-Default Guardrail (Rule 2)
  if (
    !change.reversible ||
    !change.rollbackAction ||
    !isValidRollbackPayload(change.rollbackPayload)
  ) {
    return {
      executed: false,
      success: false,
      message:
        "Refused rollback: change must be reversible with a rollbackAction and valid rollbackPayload",
      execution: null,
      healthCheckJobId: null,
    };
  }

  // Defense-in-depth: Never auto-heal stateful changes or paused environments
  if (modeUsed === "auto_heal") {
    if (environment.autoHealPaused) {
      return {
        executed: false,
        success: false,
        message: "Refused auto_heal: environment autoHealPaused is enabled",
        execution: null,
        healthCheckJobId: null,
      };
    }
    if (
      change.stateful ||
      isActionDefaultStateful(change.source, change.rollbackAction)
    ) {
      return {
        executed: false,
        success: false,
        message: "Refused auto_heal: stateful changes are hard-blocked",
        execution: null,
        healthCheckJobId: null,
      };
    }
  }

  if (!isConnectorType(change.source)) {
    return {
      executed: false,
      success: false,
      message: `Unknown connector type for rollback: ${change.source}`,
      execution: null,
      healthCheckJobId: null,
    };
  }

  const connectorType: ConnectorType = change.source;
  const executor = deps.registry.getRollbackExecutor(connectorType);
  if (!executor) {
    return {
      executed: false,
      success: false,
      message: `No RollbackExecutor registered for connector "${connectorType}"`,
      execution: null,
      healthCheckJobId: null,
    };
  }

  const connectorConfig = await deps.repository.findConnectorConfig(
    environment.id,
    connectorType
  );
  if (!connectorConfig || !connectorConfig.enabled) {
    return {
      executed: false,
      success: false,
      message: `Connector "${connectorType}" is not enabled in environment "${environment.slug}"`,
      execution: null,
      healthCheckJobId: null,
    };
  }

  let decryptedCredentials: Record<string, unknown> = {};
  if (
    "ciphertext" in connectorConfig.credentials &&
    typeof connectorConfig.credentials.ciphertext === "string"
  ) {
    try {
      decryptedCredentials = decryptJson(
        connectorConfig.credentials.ciphertext,
        deps.encryptionKey
      );
    } catch (error) {
      return {
        executed: false,
        success: false,
        message: `Failed to decrypt credentials for "${connectorType}": ${error instanceof Error ? error.message : String(error)}`,
        execution: null,
        healthCheckJobId: null,
      };
    }
  }

  const pendingExecution = await deps.repository.createRollbackExecution({
    environmentId: environment.id,
    incidentId,
    changeEventId: change.id,
    connectorType,
    actionName: change.rollbackAction,
    modeUsed,
    triggeredBy,
    status: "pending",
  });

  let outcome: { success: boolean; message: string; externalUrl?: string };
  try {
    outcome = await executor.execute(
      change.rollbackAction,
      change.rollbackPayload,
      decryptedCredentials
    );
  } catch (error) {
    outcome = {
      success: false,
      message: `Rollback executor threw unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (outcome.success) {
    const completedExecution = await deps.repository.updateRollbackExecution(
      environment.id,
      pendingExecution.id,
      {
        status: "succeeded",
        message: outcome.message,
        externalUrl: outcome.externalUrl ?? null,
      }
    );

    await deps.repository.updateIncident(environment.id, incidentId, {
      status: "rolled_back",
      executedRollbackId: pendingExecution.id,
    });

    if (modeUsed === "auto_heal") {
      await deps.guardrailStore.recordAutoRollback(
        environment.id,
        change.service,
        environment.rateLimitWindowMinutes,
        nowMs
      );
    }

    const postRecoveryAction =
      change.rollbackPayload.postRecoveryAction &&
      typeof change.rollbackPayload.postRecoveryAction === "object"
        ? (change.rollbackPayload.postRecoveryAction as PostRecoveryActionSpec)
        : undefined;

    const { jobId } = await deps.healthCheckScheduler.schedule(
      {
        environmentId: environment.id,
        incidentId,
        rollbackExecutionId: pendingExecution.id,
        service: change.service,
        rollbackCompletedAt: new Date(nowMs).toISOString(),
        postRecoveryAction,
      },
      params.healthCheckDelayMs ?? DEFAULT_HEALTH_CHECK_DELAY_MS
    );

    const revertPr = await maybeOpenAsyncRevertPr({
      environment,
      incidentId,
      change,
      repository: deps.repository,
      registry: deps.registry,
      encryptionKey: deps.encryptionKey,
    });

    return {
      executed: true,
      success: true,
      message: outcome.message,
      execution: completedExecution ?? pendingExecution,
      healthCheckJobId: jobId,
      revertPr,
    };
  }

  const failedExecution = await deps.repository.updateRollbackExecution(
    environment.id,
    pendingExecution.id,
    {
      status: "failed",
      message: outcome.message,
      externalUrl: outcome.externalUrl ?? null,
      healthCheckStatus: "skipped",
    }
  );

  await deps.repository.updateIncident(environment.id, incidentId, {
    status: "rollback_failed",
    executedRollbackId: pendingExecution.id,
  });

  if (modeUsed === "auto_heal" && environment.cooldownOnHealthCheckFailure) {
    await deps.guardrailStore.triggerCooldown(
      environment.id,
      change.service,
      environment.cooldownMinutes,
      nowMs
    );
  }

  return {
    executed: true,
    success: false,
    message: outcome.message,
    execution: failedExecution ?? pendingExecution,
    healthCheckJobId: null,
  };
}
