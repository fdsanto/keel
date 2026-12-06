import { isActionDefaultStateful } from "@/lib/adapters/catalog";
import type {
  ActionDefinition,
  ActionPolicy,
  ChangeEvent,
  Environment,
  PolicyMode,
} from "@/lib/adapters/types";
import type { GuardrailStore } from "./guardrail-store";

export type BreakerReason =
  | "environment_mismatch"
  | "policy_mismatch"
  | "policy_disabled"
  | "policy_missing_default_notify"
  | "not_reversible"
  | "missing_rollback_action"
  | "missing_rollback_payload"
  | "stateful_change_blocked"
  | "environment_auto_heal_paused"
  | "rate_limit_exceeded"
  | "service_in_cooldown"
  | "confidence_below_threshold";

export interface PolicyEvaluationInput {
  environment: Environment;
  change: ChangeEvent;
  suspectScore: number;
  /** Matched ActionPolicy row for (environmentId, connectorType, actionName), or null if not yet configured. */
  policy: ActionPolicy | null;
  /** Optional explicit ActionDefinition override (defaults to catalog lookup). */
  actionDefinition?: ActionDefinition | null;
  /** Timestamp (ms) for deterministic sliding-window and cooldown checks. */
  nowMs?: number;
}

export interface PolicyDecision {
  configuredMode: PolicyMode;
  effectiveMode: PolicyMode;
  shouldAutoHeal: boolean;
  allowOneClickApprove: boolean;
  shouldNotify: boolean;
  canExecuteRollback: boolean;
  triggeredBreakers: BreakerReason[];
  reasons: string[];
  allowedApproverGroup: string | null;
}

export function isValidRollbackPayload(
  payload: unknown
): payload is Record<string, unknown> {
  return (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    Object.keys(payload).length > 0
  );
}

/**
 * Evaluates whether a ranked suspect ChangeEvent may be remediated automatically,
 * offered via 1-Click Approve, notified only, or suppressed.
 *
 * Strict Evaluation Order (Architectural Rules 2, 3, 4 & Tech Spec Section 6):
 * 1. Hard Environment Isolation check
 * 2. Policy lookup (missing row defaults to `notify_only`; `disabled` halts immediately)
 * 3. Reversible-by-Default integrity gate (`reversible === true`, action present, non-empty `rollbackPayload`)
 * 4. Global Kill Switch (`Environment.autoHealPaused` downgrades `auto_heal` -> `notify_only`)
 * 5. Hard Circuit Breakers (stateful change/action, Redis failure cooldown, Redis rolling rate limit)
 * 6. Confidence threshold (`suspectScore >= policy.minConfidenceScore`, else downgrades `auto_heal` -> `one_click`)
 */
export async function evaluateRemediationPolicy(
  input: PolicyEvaluationInput,
  store: GuardrailStore
): Promise<PolicyDecision> {
  const { environment, change, suspectScore, policy, actionDefinition } = input;
  const nowMs = input.nowMs ?? Date.now();
  const triggeredBreakers: BreakerReason[] = [];
  const reasons: string[] = [];

  // 1. Hard Environment Isolation
  if (
    change.environmentId !== environment.id ||
    (policy !== null && policy.environmentId !== environment.id)
  ) {
    return {
      configuredMode: policy?.mode ?? "notify_only",
      effectiveMode: "disabled",
      shouldAutoHeal: false,
      allowOneClickApprove: false,
      shouldNotify: false,
      canExecuteRollback: false,
      triggeredBreakers: ["environment_mismatch"],
      reasons: [
        "Hard isolation violation: change event or policy does not belong to target environment",
      ],
      allowedApproverGroup: null,
    };
  }

  // 2. Policy Lookup (default all missing or mismatched policies to `notify_only`)
  const policyMatchesChange =
    policy !== null &&
    policy.connectorType === change.source &&
    (change.rollbackAction === null ||
      policy.actionName === change.rollbackAction);

  const effectivePolicy = policyMatchesChange ? policy : null;
  const configuredMode: PolicyMode = effectivePolicy
    ? effectivePolicy.mode
    : "notify_only";
  const minConfidenceScore = effectivePolicy
    ? effectivePolicy.minConfidenceScore
    : 80;
  const allowedApproverGroup = effectivePolicy?.allowedApproverGroup ?? null;

  if (!policy) {
    triggeredBreakers.push("policy_missing_default_notify");
    reasons.push("No ActionPolicy configured; defaulting to notify_only");
  } else if (!policyMatchesChange) {
    triggeredBreakers.push("policy_mismatch");
    reasons.push(
      `ActionPolicy (${policy.connectorType}/${policy.actionName}) does not match change (${change.source}/${change.rollbackAction ?? "none"}); defaulting to notify_only`
    );
  }

  if (configuredMode === "disabled") {
    return {
      configuredMode: "disabled",
      effectiveMode: "disabled",
      shouldAutoHeal: false,
      allowOneClickApprove: false,
      shouldNotify: false,
      canExecuteRollback: false,
      triggeredBreakers: ["policy_disabled"],
      reasons: ["ActionPolicy mode is disabled"],
      allowedApproverGroup,
    };
  }

  // 3. Reversible-by-Default Guardrail (must hold for any rollback execution)
  let canExecuteRollback = true;

  if (!change.reversible) {
    canExecuteRollback = false;
    triggeredBreakers.push("not_reversible");
    reasons.push("Blocked execution: change is not marked reversible");
  }

  if (!change.rollbackAction || change.rollbackAction.trim().length === 0) {
    canExecuteRollback = false;
    triggeredBreakers.push("missing_rollback_action");
    reasons.push("Blocked execution: change has no rollbackAction");
  }

  if (!isValidRollbackPayload(change.rollbackPayload)) {
    canExecuteRollback = false;
    triggeredBreakers.push("missing_rollback_payload");
    reasons.push("Blocked execution: change has no valid rollbackPayload");
  }

  if (!canExecuteRollback) {
    return {
      configuredMode,
      effectiveMode: "notify_only",
      shouldAutoHeal: false,
      allowOneClickApprove: false,
      shouldNotify: true,
      canExecuteRollback: false,
      triggeredBreakers,
      reasons,
      allowedApproverGroup,
    };
  }

  let effectiveMode: PolicyMode = configuredMode;

  // 4. Hard Stateful Circuit Breaker (never auto-heal stateful changes or stateful actions)
  const isStatefulAction =
    actionDefinition !== undefined && actionDefinition !== null
      ? actionDefinition.defaultStateful
      : isActionDefaultStateful(change.source, change.rollbackAction);

  if (change.stateful || isStatefulAction) {
    triggeredBreakers.push("stateful_change_blocked");
    reasons.push(
      "Hard circuit breaker: stateful changes/actions are permanently blocked from auto_heal"
    );
    if (effectiveMode === "auto_heal") {
      effectiveMode = "notify_only";
    }
  }

  // 5. Global Environment Kill Switch
  if (environment.autoHealPaused) {
    triggeredBreakers.push("environment_auto_heal_paused");
    reasons.push(
      `Global pause active for environment "${environment.slug}": auto_heal downgraded to notify_only`
    );
    if (effectiveMode === "auto_heal") {
      effectiveMode = "notify_only";
    }
  }

  // 6. Redis Rate Limit & Cooldown Breakers (evaluated when configuredMode === 'auto_heal')
  if (configuredMode === "auto_heal") {
    if (environment.cooldownOnHealthCheckFailure) {
      const inCooldown = await store.isInCooldown(
        environment.id,
        change.service,
        nowMs
      );
      if (inCooldown) {
        triggeredBreakers.push("service_in_cooldown");
        reasons.push(
          `Cooldown active for service "${change.service}" after failed health check`
        );
        if (effectiveMode === "auto_heal") {
          effectiveMode = "notify_only";
        }
      }
    }

    const recentCount = await store.getAutoRollbackCount(
      environment.id,
      change.service,
      environment.rateLimitWindowMinutes,
      nowMs
    );
    if (recentCount >= environment.rateLimitMaxRollbacks) {
      triggeredBreakers.push("rate_limit_exceeded");
      reasons.push(
        `Rate limit reached for service "${change.service}" (${recentCount}/${environment.rateLimitMaxRollbacks} automated rollbacks in ${environment.rateLimitWindowMinutes}m)`
      );
      if (effectiveMode === "auto_heal") {
        effectiveMode = "notify_only";
      }
    }
  }

  // 7. Confidence Threshold Enforcement
  if (effectiveMode === "auto_heal" && suspectScore < minConfidenceScore) {
    triggeredBreakers.push("confidence_below_threshold");
    reasons.push(
      `Confidence score ${suspectScore} is below minConfidenceScore ${minConfidenceScore}; downgraded to one_click`
    );
    effectiveMode = "one_click";
  }

  if (reasons.length === 0) {
    reasons.push(`Authorized under policy mode "${effectiveMode}"`);
  }

  return {
    configuredMode,
    effectiveMode,
    shouldAutoHeal: effectiveMode === "auto_heal",
    allowOneClickApprove:
      effectiveMode === "one_click" || effectiveMode === "auto_heal",
    shouldNotify: true,
    canExecuteRollback: true,
    triggeredBreakers,
    reasons,
    allowedApproverGroup,
  };
}
