import type { AdapterRegistry } from "@/lib/adapters/registry";
import type { ChangeEvent, ConnectorType, Environment } from "@/lib/adapters/types";
import { decryptJson } from "@/lib/crypto";
import type { KeelRepository } from "@/lib/ingest/repository";

export interface PostRecoveryActionSpec {
  connectorType: ConnectorType;
  actionName: string;
  payload: Record<string, unknown>;
}

export interface AsyncRepoHygieneResult {
  attempted: boolean;
  success: boolean;
  message: string;
  externalUrl?: string;
}

/**
 * Two-Speed Remediation (Speed 2 — Async Repo Hygiene):
 * After a running deployment rollback succeeds (e.g. ArgoCD or K8s rollout_undo),
 * optionally opens a GitHub Revert PR when `githubRevert` metadata is present
 * and the environment's `github/create_revert_pr` policy is set to `auto_heal`.
 */
export async function maybeOpenAsyncRevertPr(params: {
  environment: Environment;
  incidentId: string;
  change: ChangeEvent;
  repository: KeelRepository;
  registry: AdapterRegistry;
  encryptionKey?: string;
}): Promise<AsyncRepoHygieneResult | null> {
  const { environment, incidentId, change, repository, registry, encryptionKey } =
    params;

  if (change.changeType !== "deployment" || change.source === "github") {
    return null;
  }

  const revertMeta =
    (change.rollbackPayload?.githubRevert as
      | Record<string, unknown>
      | undefined) ??
    (change.diff?.githubRevert as Record<string, unknown> | undefined);

  if (!revertMeta || typeof revertMeta !== "object") {
    return null;
  }

  if (environment.autoHealPaused) {
    return {
      attempted: false,
      success: false,
      message: "Skipped async Revert PR: environment auto-heal is paused",
    };
  }

  const policy = await repository.findActionPolicy(
    environment.id,
    "github",
    "create_revert_pr"
  );
  if (!policy || policy.mode !== "auto_heal") {
    return {
      attempted: false,
      success: false,
      message: `Skipped async Revert PR: github/create_revert_pr policy is "${policy?.mode ?? "notify_only"}"`,
    };
  }

  const executor = registry.getRollbackExecutor("github");
  const cfg = await repository.findConnectorConfig(environment.id, "github");
  if (!executor || !cfg || !cfg.enabled) {
    return null;
  }

  let credentials: Record<string, unknown> = {};
  if (
    "ciphertext" in cfg.credentials &&
    typeof cfg.credentials.ciphertext === "string"
  ) {
    try {
      credentials = decryptJson(cfg.credentials.ciphertext, encryptionKey);
    } catch {
      return {
        attempted: false,
        success: false,
        message: "Skipped async Revert PR: failed to decrypt GitHub credentials",
      };
    }
  }

  const execRow = await repository.createRollbackExecution({
    environmentId: environment.id,
    incidentId,
    changeEventId: change.id,
    connectorType: "github",
    actionName: "create_revert_pr",
    modeUsed: "auto_heal",
    triggeredBy: "two-speed:repo-hygiene",
    status: "pending",
  });

  const result = await executor.execute(
    "create_revert_pr",
    revertMeta,
    credentials
  );

  await repository.updateRollbackExecution(environment.id, execRow.id, {
    status: result.success ? "succeeded" : "failed",
    message: result.message,
    externalUrl: result.externalUrl ?? null,
    healthCheckStatus: "skipped",
  });

  return {
    attempted: true,
    success: result.success,
    message: result.message,
    externalUrl: result.externalUrl,
  };
}

/**
 * Post-Recovery Hook (e.g., AWS SQS DLQ Redrive via `StartMessageMoveTask`):
 * Executed ONLY after the 5-minute post-rollback health check passes and
 * the target action's ActionPolicy is set to `auto_heal` (and env is unpaused).
 */
export async function maybeExecutePostRecoveryAction(params: {
  environment: Environment;
  action: PostRecoveryActionSpec;
  repository: KeelRepository;
  registry: AdapterRegistry;
  encryptionKey?: string;
}): Promise<AsyncRepoHygieneResult> {
  const { environment, action, repository, registry, encryptionKey } = params;

  if (environment.autoHealPaused) {
    return {
      attempted: false,
      success: false,
      message: `Skipped post-recovery ${action.actionName}: environment auto-heal is paused`,
    };
  }

  const policy = await repository.findActionPolicy(
    environment.id,
    action.connectorType,
    action.actionName
  );
  if (!policy || policy.mode !== "auto_heal") {
    return {
      attempted: false,
      success: false,
      message: `Skipped post-recovery ${action.actionName}: policy is "${policy?.mode ?? "notify_only"}"`,
    };
  }

  const executor = registry.getRollbackExecutor(action.connectorType);
  const cfg = await repository.findConnectorConfig(
    environment.id,
    action.connectorType
  );
  if (!executor || !cfg || !cfg.enabled) {
    return {
      attempted: false,
      success: false,
      message: `Skipped post-recovery ${action.actionName}: connector "${action.connectorType}" not enabled`,
    };
  }

  let credentials: Record<string, unknown> = {};
  if (
    "ciphertext" in cfg.credentials &&
    typeof cfg.credentials.ciphertext === "string"
  ) {
    try {
      credentials = decryptJson(cfg.credentials.ciphertext, encryptionKey);
    } catch {
      return {
        attempted: false,
        success: false,
        message: `Failed to decrypt credentials for ${action.connectorType}`,
      };
    }
  }

  const result = await executor.execute(
    action.actionName,
    action.payload,
    credentials
  );

  return {
    attempted: true,
    success: result.success,
    message: result.message,
    externalUrl: result.externalUrl,
  };
}
