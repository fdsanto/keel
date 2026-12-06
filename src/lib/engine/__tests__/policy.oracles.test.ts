import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type {
  ActionPolicy,
  ChangeEvent,
  ChangeType,
  ConnectorType,
  Environment,
  PolicyMode,
  SymptomEvent,
} from "@/lib/adapters/types";
import { InMemoryGuardrailStore } from "@/lib/engine/guardrail-store";
import { evaluateRemediationPolicy } from "@/lib/engine/policy";
import { rankSuspects } from "@/lib/engine/ranker";

const BASE_MS = Date.parse("2026-12-06T12:00:00.000Z");

type EnvKey = "env-prod" | "env-staging";
type ServiceKey = "checkout" | "billing";
type ActionPreset = "toggle_flag_off" | "flush_redis_db";

type PolicyOp =
  | { kind: "advance"; minutes: number }
  | { kind: "set_paused"; env: EnvKey; paused: boolean }
  | { kind: "fail_health_check"; env: EnvKey; service: ServiceKey }
  | { kind: "clear_cooldown"; env: EnvKey; service: ServiceKey }
  | {
      kind: "evaluate";
      env: EnvKey;
      crossEnv: boolean;
      service: ServiceKey;
      actionPreset: ActionPreset;
      hasPolicy: boolean;
      mode: PolicyMode;
      minConfidence: number;
      score: number;
      reversible: boolean;
      stateful: boolean;
      hasPayload: boolean;
    };

interface PolicyHistory {
  rateLimitMax: number;
  rateLimitWindowMinutes: number;
  cooldownMinutes: number;
  ops: PolicyOp[];
}

interface ObservedEvalStep {
  stepIndex: number;
  effectiveMode: PolicyMode;
  shouldAutoHeal: boolean;
  canExecuteRollback: boolean;
}

const envArb = fc.constantFrom<EnvKey>("env-prod", "env-staging");
const serviceArb = fc.constantFrom<ServiceKey>("checkout", "billing");
const actionPresetArb = fc.constantFrom<ActionPreset>(
  "toggle_flag_off",
  "flush_redis_db"
);
const modeArb = fc.constantFrom<PolicyMode>(
  "disabled",
  "notify_only",
  "one_click",
  "auto_heal"
);

const policyOpArb: fc.Arbitrary<PolicyOp> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      minutes: fc.integer({ min: 1, max: 35 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("set_paused" as const),
      env: envArb,
      paused: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("fail_health_check" as const),
      env: envArb,
      service: serviceArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("clear_cooldown" as const),
      env: envArb,
      service: serviceArb,
    }),
  },
  {
    weight: 9,
    arbitrary: fc.record({
      kind: fc.constant("evaluate" as const),
      env: envArb,
      crossEnv: fc.oneof(
        { weight: 5, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) }
      ),
      service: serviceArb,
      actionPreset: fc.oneof(
        { weight: 4, arbitrary: fc.constant("toggle_flag_off" as const) },
        { weight: 1, arbitrary: fc.constant("flush_redis_db" as const) }
      ),
      hasPolicy: fc.oneof(
        { weight: 4, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) }
      ),
      mode: fc.oneof(
        { weight: 4, arbitrary: fc.constant("auto_heal" as const) },
        { weight: 1, arbitrary: modeArb }
      ),
      minConfidence: fc.integer({ min: 65, max: 90 }),
      score: fc.integer({ min: 55, max: 100 }),
      reversible: fc.oneof(
        { weight: 5, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) }
      ),
      stateful: fc.oneof(
        { weight: 5, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) }
      ),
      hasPayload: fc.oneof(
        { weight: 5, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) }
      ),
    }),
  }
);

const policyHistoryArb: fc.Arbitrary<PolicyHistory> = fc.record({
  rateLimitMax: fc.integer({ min: 1, max: 3 }),
  rateLimitWindowMinutes: fc.constant(60),
  cooldownMinutes: fc.constant(30),
  ops: fc.array(policyOpArb, { minLength: 1, maxLength: 10 }),
});

function buildEnv(
  envKey: EnvKey,
  paused: boolean,
  history: PolicyHistory
): Environment {
  return {
    id: envKey,
    name: envKey === "env-prod" ? "Prod" : "Staging",
    slug: envKey === "env-prod" ? "prod" : "staging",
    slackChannelId: envKey === "env-prod" ? "#prod-incidents" : "#keel-staging",
    autoHealPaused: paused,
    rateLimitMaxRollbacks: history.rateLimitMax,
    rateLimitWindowMinutes: history.rateLimitWindowMinutes,
    cooldownOnHealthCheckFailure: true,
    cooldownMinutes: history.cooldownMinutes,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

function buildChangeAndPolicy(
  op: Extract<PolicyOp, { kind: "evaluate" }>,
  stepIndex: number
): { change: ChangeEvent; policy: ActionPolicy | null } {
  const connector: ConnectorType =
    op.actionPreset === "toggle_flag_off" ? "launchdarkly" : "k8s_agent";

  const changeEnv: EnvKey = op.crossEnv
    ? op.env === "env-prod"
      ? "env-staging"
      : "env-prod"
    : op.env;

  const change: ChangeEvent = {
    id: `chg-${stepIndex}`,
    environmentId: changeEnv,
    externalId: `ext-${stepIndex}`,
    source: connector,
    timestamp: new Date(BASE_MS).toISOString(),
    service: op.service,
    tenantId: null,
    changeType:
      op.actionPreset === "toggle_flag_off" ? "feature_flag" : "infra",
    summary: `Op ${stepIndex}`,
    diff: {},
    reversible: op.reversible,
    stateful: op.stateful,
    rollbackAction: op.actionPreset,
    rollbackPayload: op.hasPayload ? { key: "target" } : null,
  };

  const policy: ActionPolicy | null = op.hasPolicy
    ? {
        id: `pol-${stepIndex}`,
        environmentId: op.env,
        connectorType: connector,
        actionName: op.actionPreset,
        mode: op.mode,
        minConfidenceScore: op.minConfidence,
        allowedApproverGroup: null,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }
    : null;

  return { change, policy };
}

/**
 * Independent reference oracle model for the Policy Engine & Circuit Breakers.
 * Shares no implementation code with `evaluateRemediationPolicy` or `InMemoryGuardrailStore`.
 */
function runPolicyReferenceModel(history: PolicyHistory): ObservedEvalStep[] {
  let nowMs = BASE_MS;
  const paused: Record<EnvKey, boolean> = {
    "env-prod": false,
    "env-staging": false,
  };
  const rollbacks: Record<string, number[]> = {};
  const cooldownUntil: Record<string, number> = {};
  const expected: ObservedEvalStep[] = [];

  for (let i = 0; i < history.ops.length; i++) {
    const op = history.ops[i]!;
    if (op.kind === "advance") {
      nowMs += op.minutes * 60_000;
      continue;
    }
    if (op.kind === "set_paused") {
      paused[op.env] = op.paused;
      continue;
    }
    if (op.kind === "fail_health_check") {
      const key = `${op.env}:${op.service}`;
      const nextUntil = nowMs + history.cooldownMinutes * 60_000;
      cooldownUntil[key] = Math.max(cooldownUntil[key] ?? 0, nextUntil);
      continue;
    }
    if (op.kind === "clear_cooldown") {
      delete cooldownUntil[`${op.env}:${op.service}`];
      continue;
    }

    // Evaluate step
    if (op.crossEnv) {
      expected.push({
        stepIndex: i,
        effectiveMode: "disabled",
        shouldAutoHeal: false,
        canExecuteRollback: false,
      });
      continue;
    }

    const configuredMode: PolicyMode = op.hasPolicy ? op.mode : "notify_only";
    if (configuredMode === "disabled") {
      expected.push({
        stepIndex: i,
        effectiveMode: "disabled",
        shouldAutoHeal: false,
        canExecuteRollback: false,
      });
      continue;
    }

    const canExecuteRollback = op.reversible && op.hasPayload;
    if (!canExecuteRollback) {
      expected.push({
        stepIndex: i,
        effectiveMode: "notify_only",
        shouldAutoHeal: false,
        canExecuteRollback: false,
      });
      continue;
    }

    const key = `${op.env}:${op.service}`;
    const cutoffMs = nowMs - history.rateLimitWindowMinutes * 60_000;
    const recentRollbacks = (rollbacks[key] ?? []).filter(
      (ts) => ts > cutoffMs && ts <= nowMs
    );
    rollbacks[key] = recentRollbacks;

    const inCooldown = (cooldownUntil[key] ?? 0) > nowMs;
    const rateLimited = recentRollbacks.length >= history.rateLimitMax;
    const isStateful = op.stateful || op.actionPreset === "flush_redis_db";
    const envPaused = paused[op.env];

    let effectiveMode: PolicyMode = configuredMode;
    if (effectiveMode === "auto_heal") {
      if (isStateful || envPaused || inCooldown || rateLimited) {
        effectiveMode = "notify_only";
      } else if (op.score < op.minConfidence) {
        effectiveMode = "one_click";
      }
    }

    const shouldAutoHeal = effectiveMode === "auto_heal";
    if (shouldAutoHeal) {
      recentRollbacks.push(nowMs);
    }

    expected.push({
      stepIndex: i,
      effectiveMode,
      shouldAutoHeal,
      canExecuteRollback: true,
    });
  }

  return expected;
}

const POLICY_STATES = [
  "auto_heal_granted",
  "stateful_blocked",
  "paused_downgrade",
  "rate_limit_tripped",
  "cooldown_tripped",
  "below_confidence",
  "non_reversible_blocked",
  "env_isolation_blocked",
] as const;

function makeGoodAutoHealEval(
  overrides: Partial<Extract<PolicyOp, { kind: "evaluate" }>> = {}
): Extract<PolicyOp, { kind: "evaluate" }> {
  return {
    kind: "evaluate",
    env: "env-prod",
    crossEnv: false,
    service: "checkout",
    actionPreset: "toggle_flag_off",
    hasPolicy: true,
    mode: "auto_heal",
    minConfidence: 80,
    score: 92,
    reversible: true,
    stateful: false,
    hasPayload: true,
    ...overrides,
  };
}

oracleProperty({
  id: "keel-policy-engine-guardrails",
  owns: ["src/lib/engine/policy.ts", "src/lib/engine/guardrail-store.ts"],
  law: {
    statement:
      "The Policy Engine and GuardrailStore match the independent safety model on every sequence of evaluations, pauses, rate limits, and health-check cooldowns, and never authorize auto_heal when any safety breaker applies.",
    authority:
      "keel_complete_technical_specification.md §6 & keel_agent_workspace_rules.md Rules 2-4",
    limits:
      "Exercises InMemoryGuardrailStore rather than a live Redis socket.",
  },
  histories: {
    arbitrary: policyHistoryArb,
    runs: 80,
    fixedSeeds: [20261206],
    states: POLICY_STATES,
    constructed: [
      {
        name: "auto-heal-then-rate-limit",
        enters: ["auto_heal_granted", "rate_limit_tripped"],
        build: (base) => ({
          ...base,
          rateLimitMax: 2,
          ops: [
            makeGoodAutoHealEval(),
            makeGoodAutoHealEval(),
            makeGoodAutoHealEval(),
          ],
        }),
      },
      {
        name: "stateful-action-hard-block",
        enters: ["stateful_blocked"],
        build: (base) => ({
          ...base,
          ops: [
            makeGoodAutoHealEval({
              actionPreset: "flush_redis_db",
              stateful: false,
            }),
          ],
        }),
      },
      {
        name: "paused-env-downgrade",
        enters: ["paused_downgrade"],
        build: (base) => ({
          ...base,
          ops: [
            { kind: "set_paused", env: "env-prod", paused: true },
            makeGoodAutoHealEval(),
          ],
        }),
      },
      {
        name: "cooldown-after-failed-health-check",
        enters: ["cooldown_tripped"],
        build: (base) => ({
          ...base,
          ops: [
            { kind: "fail_health_check", env: "env-prod", service: "checkout" },
            makeGoodAutoHealEval(),
          ],
        }),
      },
      {
        name: "below-confidence-downgrade",
        enters: ["below_confidence"],
        build: (base) => ({
          ...base,
          ops: [makeGoodAutoHealEval({ minConfidence: 85, score: 72 })],
        }),
      },
      {
        name: "non-reversible-hard-block",
        enters: ["non_reversible_blocked"],
        build: (base) => ({
          ...base,
          ops: [makeGoodAutoHealEval({ reversible: false })],
        }),
      },
      {
        name: "cross-env-isolation-block",
        enters: ["env_isolation_blocked"],
        build: (base) => ({
          ...base,
          ops: [
            makeGoodAutoHealEval({
              env: "env-prod",
              crossEnv: true,
            }),
          ],
        }),
      },
    ],
  },
  model: (plan) => runPolicyReferenceModel(plan),
  driver: async (plan, observe) => {
    const store = new InMemoryGuardrailStore();
    let nowMs = BASE_MS;
    const paused: Record<EnvKey, boolean> = {
      "env-prod": false,
      "env-staging": false,
    };

    for (let i = 0; i < plan.ops.length; i++) {
      const op = plan.ops[i]!;
      if (op.kind === "advance") {
        nowMs += op.minutes * 60_000;
        continue;
      }
      if (op.kind === "set_paused") {
        paused[op.env] = op.paused;
        continue;
      }
      if (op.kind === "fail_health_check") {
        await store.triggerCooldown(
          op.env,
          op.service,
          plan.cooldownMinutes,
          nowMs
        );
        continue;
      }
      if (op.kind === "clear_cooldown") {
        await store.clearCooldown(op.env, op.service);
        continue;
      }

      const environment = buildEnv(op.env, paused[op.env], plan);
      const { change, policy } = buildChangeAndPolicy(op, i);

      const decision = await evaluateRemediationPolicy(
        {
          environment,
          change,
          suspectScore: op.score,
          policy,
          nowMs,
        },
        store
      );

      if (decision.shouldAutoHeal) {
        observe("reach", "auto_heal_granted");
        await store.recordAutoRollback(
          environment.id,
          change.service,
          environment.rateLimitWindowMinutes,
          nowMs
        );
      }
      if (decision.triggeredBreakers.includes("stateful_change_blocked")) {
        observe("reach", "stateful_blocked");
      }
      if (decision.triggeredBreakers.includes("environment_auto_heal_paused")) {
        observe("reach", "paused_downgrade");
      }
      if (decision.triggeredBreakers.includes("rate_limit_exceeded")) {
        observe("reach", "rate_limit_tripped");
      }
      if (decision.triggeredBreakers.includes("service_in_cooldown")) {
        observe("reach", "cooldown_tripped");
      }
      if (decision.triggeredBreakers.includes("confidence_below_threshold")) {
        observe("reach", "below_confidence");
      }
      if (decision.triggeredBreakers.includes("not_reversible")) {
        observe("reach", "non_reversible_blocked");
      }
      if (decision.triggeredBreakers.includes("environment_mismatch")) {
        observe("reach", "env_isolation_blocked");
      }

      observe("eval", {
        stepIndex: i,
        effectiveMode: decision.effectiveMode,
        shouldAutoHeal: decision.shouldAutoHeal,
        canExecuteRollback: decision.canExecuteRollback,
      } satisfies ObservedEvalStep);
    }
  },
  check: (_plan, observations, expected) => {
    const actualSteps = observations
      .filter((o) => o.checkpoint === "eval")
      .map((o) => o.value as ObservedEvalStep);

    return (
      differs(
        "eval",
        "policy-model-agreement",
        actualSteps,
        expected,
        "policy engine decision stream diverged from safety reference model"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "mutant-ignores-auto-heal-paused",
      law: "policy-model-agreement",
      history: { constructed: "paused-env-downgrade" },
      driver: async (plan, observe) => {
        const store = new InMemoryGuardrailStore();
        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.kind !== "evaluate") continue;
          // Buggy mutant: passes autoHealPaused: false even when paused
          const environment = buildEnv(op.env, false, plan);
          const { change, policy } = buildChangeAndPolicy(op, i);
          const decision = await evaluateRemediationPolicy(
            { environment, change, suspectScore: op.score, policy, nowMs: BASE_MS },
            store
          );
          observe("eval", {
            stepIndex: i,
            effectiveMode: decision.effectiveMode,
            shouldAutoHeal: decision.shouldAutoHeal,
            canExecuteRollback: decision.canExecuteRollback,
          });
        }
      },
    },
    {
      name: "mutant-ignores-rate-limit-recording",
      law: "policy-model-agreement",
      history: { constructed: "auto-heal-then-rate-limit" },
      driver: async (plan, observe) => {
        const store = new InMemoryGuardrailStore();
        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.kind !== "evaluate") continue;
          const environment = buildEnv(op.env, false, plan);
          const { change, policy } = buildChangeAndPolicy(op, i);
          const decision = await evaluateRemediationPolicy(
            { environment, change, suspectScore: op.score, policy, nowMs: BASE_MS },
            store
          );
          // Buggy mutant: forgets to call store.recordAutoRollback
          observe("eval", {
            stepIndex: i,
            effectiveMode: decision.effectiveMode,
            shouldAutoHeal: decision.shouldAutoHeal,
            canExecuteRollback: decision.canExecuteRollback,
          });
        }
      },
    },
  ],
});

interface RankerHistory {
  symptomEnv: EnvKey;
  symptomService: ServiceKey;
  symptomTenant: string | null;
  candidates: Array<{
    id: string;
    env: EnvKey;
    service: ServiceKey;
    tenant: string | null;
    minutesBefore: number;
    changeType: ChangeType;
    reversible: boolean;
  }>;
}

const changeTypeArb = fc.constantFrom<ChangeType>(
  "feature_flag",
  "tenant_setting",
  "code_merge",
  "deployment",
  "infra"
);

const tenantArb = fc.constantFrom<string | null>(
  null,
  "tenant-a",
  "tenant-b"
);

const rankerHistoryArb: fc.Arbitrary<RankerHistory> = fc.record({
  symptomEnv: envArb,
  symptomService: serviceArb,
  symptomTenant: tenantArb,
  candidates: fc
    .array(
      fc.record({
        env: envArb,
        service: serviceArb,
        tenant: tenantArb,
        minutesBefore: fc.integer({ min: -10, max: 85 }),
        changeType: changeTypeArb,
        reversible: fc.boolean(),
      }),
      { minLength: 1, maxLength: 14 }
    )
    .map((items) =>
      items.map((item, idx) => ({
        ...item,
        id: `chg-${String(idx).padStart(2, "0")}`,
      }))
    ),
});

oracleProperty({
  id: "keel-ranker-invariants",
  owns: ["src/lib/engine/ranker.ts"],
  law: {
    statement:
      "rankSuspects is strictly permutation-invariant, enforces hard environment isolation, excludes out-of-window events, and keeps every score within [0, 100].",
    authority:
      "keel_complete_technical_specification.md §6 & keel_agent_workspace_rules.md Rule 4",
    limits:
      "Verifies structural invariants rather than re-implementing temporal arithmetic.",
  },
  histories: {
    arbitrary: rankerHistoryArb,
    runs: 80,
    fixedSeeds: [20261206],
  },
  model: (plan) => {
    const eligibleIds = plan.candidates
      .filter(
        (c) =>
          c.env === plan.symptomEnv &&
          c.minutesBefore >= 0 &&
          c.minutesBefore <= 60
      )
      .map((c) => c.id)
      .sort();
    return { eligibleIds };
  },
  driver: (plan, observe) => {
    const symptom: SymptomEvent = {
      id: "sym-oracle",
      environmentId: plan.symptomEnv,
      externalId: "ext-sym",
      source: "sentry",
      timestamp: new Date(BASE_MS).toISOString(),
      severity: "p0",
      service: plan.symptomService,
      tenantId: plan.symptomTenant,
      title: "Oracle symptom",
      errorRate: 0.5,
      rawUrl: null,
      metadata: {},
    };

    const changes: ChangeEvent[] = plan.candidates.map((c) => ({
      id: c.id,
      environmentId: c.env,
      externalId: `ext-${c.id}`,
      source: "launchdarkly",
      timestamp: new Date(BASE_MS - c.minutesBefore * 60_000).toISOString(),
      service: c.service,
      tenantId: c.tenant,
      changeType: c.changeType,
      summary: c.id,
      diff: {},
      reversible: c.reversible,
      stateful: false,
      rollbackAction: "toggle_flag_off",
      rollbackPayload: { key: c.id },
    }));

    const forward = rankSuspects(symptom, changes);
    const reversed = rankSuspects(symptom, [...changes].reverse());

    observe("forward", forward);
    observe("reversed", reversed);
  },
  check: (_plan, observations, expected) => {
    const forward = observations.find((o) => o.checkpoint === "forward")
      ?.value as Array<{ changeEventId: string; score: number }>;
    const reversed = observations.find((o) => o.checkpoint === "reversed")
      ?.value as Array<{ changeEventId: string; score: number }>;

    const permCheck = differs(
      "reversed",
      "permutation-invariance",
      reversed,
      forward,
      "reversing candidate order changed ranked output"
    );
    if (permCheck) return permCheck;

    const observedIds = forward.map((r) => r.changeEventId).sort();
    const filterCheck = differs(
      "forward",
      "isolation-and-window-filter",
      observedIds,
      expected.eligibleIds,
      "ranked suspect IDs did not match same-environment 60-minute eligible set"
    );
    if (filterCheck) return filterCheck;

    for (const item of forward) {
      if (item.score < 0 || item.score > 100 || !Number.isInteger(item.score)) {
        return violation(
          "forward",
          `score ${item.score} out of integer [0, 100] bounds`,
          "score-bounds",
          { actual: item.score, expected: "integer in [0, 100]" }
        );
      }
    }

    return pass;
  },
});
