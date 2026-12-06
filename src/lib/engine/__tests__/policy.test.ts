import { describe, expect, it } from "vitest";
import type {
  ActionPolicy,
  ChangeEvent,
  Environment,
} from "@/lib/adapters/types";
import { InMemoryGuardrailStore } from "@/lib/engine/guardrail-store";
import { evaluateRemediationPolicy } from "@/lib/engine/policy";

const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");

function makeEnv(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-prod",
    name: "Prod",
    slug: "prod",
    slackChannelId: "#prod-incidents",
    autoHealPaused: false,
    rateLimitMaxRollbacks: 2,
    rateLimitWindowMinutes: 60,
    cooldownOnHealthCheckFailure: true,
    cooldownMinutes: 30,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeChange(overrides: Partial<ChangeEvent> = {}): ChangeEvent {
  return {
    id: "chg-1",
    environmentId: "env-prod",
    externalId: "ld-evt-1",
    source: "launchdarkly",
    timestamp: "2026-12-06T11:55:00.000Z",
    service: "checkout",
    tenantId: "tenant-acme",
    changeType: "feature_flag",
    summary: "Enabled fast-checkout flag",
    diff: { before: false, after: true },
    reversible: true,
    stateful: false,
    rollbackAction: "toggle_flag_off",
    rollbackPayload: { flagKey: "fast-checkout", targetState: false },
    ...overrides,
  };
}

function makePolicy(overrides: Partial<ActionPolicy> = {}): ActionPolicy {
  return {
    id: "pol-1",
    environmentId: "env-prod",
    connectorType: "launchdarkly",
    actionName: "toggle_flag_off",
    mode: "auto_heal",
    minConfidenceScore: 80,
    allowedApproverGroup: "S01234567",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("evaluateRemediationPolicy (Policy & Circuit-Breaker Engine)", () => {
  it("authorizes auto_heal when reversible, stateless, unpaused, under rate limit, no cooldown, and score >= minConfidence", async () => {
    const store = new InMemoryGuardrailStore();
    const decision = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange(),
        suspectScore: 80,
        policy: makePolicy({ mode: "auto_heal", minConfidenceScore: 80 }),
        nowMs: NOW_MS,
      },
      store
    );

    expect(decision.effectiveMode).toBe("auto_heal");
    expect(decision.shouldAutoHeal).toBe(true);
    expect(decision.canExecuteRollback).toBe(true);
    expect(decision.shouldNotify).toBe(true);
    expect(decision.triggeredBreakers).toEqual([]);
  });

  it("defaults to notify_only when no ActionPolicy row exists", async () => {
    const store = new InMemoryGuardrailStore();
    const decision = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange(),
        suspectScore: 100,
        policy: null,
        nowMs: NOW_MS,
      },
      store
    );

    expect(decision.configuredMode).toBe("notify_only");
    expect(decision.effectiveMode).toBe("notify_only");
    expect(decision.shouldAutoHeal).toBe(false);
    expect(decision.allowOneClickApprove).toBe(false);
    expect(decision.shouldNotify).toBe(true);
    expect(decision.triggeredBreakers).toContain("policy_missing_default_notify");
  });

  it("suppresses disabled policies completely", async () => {
    const store = new InMemoryGuardrailStore();
    const decision = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange(),
        suspectScore: 100,
        policy: makePolicy({ mode: "disabled" }),
        nowMs: NOW_MS,
      },
      store
    );

    expect(decision.effectiveMode).toBe("disabled");
    expect(decision.shouldAutoHeal).toBe(false);
    expect(decision.shouldNotify).toBe(false);
    expect(decision.canExecuteRollback).toBe(false);
    expect(decision.triggeredBreakers).toContain("policy_disabled");
  });

  it("blocks cross-environment policy or change mismatches", async () => {
    const store = new InMemoryGuardrailStore();
    const decision = await evaluateRemediationPolicy(
      {
        environment: makeEnv({ id: "env-prod" }),
        change: makeChange({ environmentId: "env-staging" }),
        suspectScore: 100,
        policy: makePolicy({ environmentId: "env-prod" }),
        nowMs: NOW_MS,
      },
      store
    );

    expect(decision.effectiveMode).toBe("disabled");
    expect(decision.canExecuteRollback).toBe(false);
    expect(decision.shouldAutoHeal).toBe(false);
    expect(decision.triggeredBreakers).toEqual(["environment_mismatch"]);
  });

  it("defaults safely to notify_only when ActionPolicy connector/action does not match the ChangeEvent", async () => {
    const store = new InMemoryGuardrailStore();
    const decision = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange({ source: "argocd", rollbackAction: "argocd_rollback" }),
        suspectScore: 100,
        policy: makePolicy({
          connectorType: "launchdarkly",
          actionName: "toggle_flag_off",
          mode: "auto_heal",
        }),
        nowMs: NOW_MS,
      },
      store
    );

    expect(decision.effectiveMode).toBe("notify_only");
    expect(decision.shouldAutoHeal).toBe(false);
    expect(decision.triggeredBreakers).toContain("policy_mismatch");
  });

  it("hard-blocks rollback execution when reversible=false or rollbackPayload is null/empty", async () => {
    const store = new InMemoryGuardrailStore();

    const nonReversible = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange({ reversible: false }),
        suspectScore: 100,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(nonReversible.canExecuteRollback).toBe(false);
    expect(nonReversible.effectiveMode).toBe("notify_only");
    expect(nonReversible.triggeredBreakers).toContain("not_reversible");

    const nullPayload = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange({ rollbackPayload: null }),
        suspectScore: 100,
        policy: makePolicy({ mode: "one_click" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(nullPayload.canExecuteRollback).toBe(false);
    expect(nullPayload.allowOneClickApprove).toBe(false);
    expect(nullPayload.effectiveMode).toBe("notify_only");
    expect(nullPayload.triggeredBreakers).toContain("missing_rollback_payload");

    const emptyPayload = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange({ rollbackPayload: {} }),
        suspectScore: 100,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(emptyPayload.canExecuteRollback).toBe(false);
    expect(emptyPayload.effectiveMode).toBe("notify_only");
    expect(emptyPayload.triggeredBreakers).toContain("missing_rollback_payload");
  });

  it("hard-blocks auto_heal on stateful changes and catalog defaultStateful actions (Kafka offsets, Redis FLUSHDB)", async () => {
    const store = new InMemoryGuardrailStore();

    const statefulChange = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange({ stateful: true }),
        suspectScore: 100,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(statefulChange.effectiveMode).toBe("notify_only");
    expect(statefulChange.shouldAutoHeal).toBe(false);
    expect(statefulChange.triggeredBreakers).toContain("stateful_change_blocked");

    const redisFlush = await evaluateRemediationPolicy(
      {
        environment: makeEnv(),
        change: makeChange({
          source: "k8s_agent",
          changeType: "infra",
          stateful: false, // Even if producer forgot to set stateful=true, catalog defaultStateful catches it!
          rollbackAction: "flush_redis_db",
          rollbackPayload: { dbIndex: 0 },
        }),
        suspectScore: 100,
        policy: makePolicy({
          connectorType: "k8s_agent",
          actionName: "flush_redis_db",
          mode: "auto_heal",
        }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(redisFlush.effectiveMode).toBe("notify_only");
    expect(redisFlush.shouldAutoHeal).toBe(false);
    expect(redisFlush.triggeredBreakers).toContain("stateful_change_blocked");
  });

  it("downgrades auto_heal to notify_only when Environment.autoHealPaused is true, while preserving one_click", async () => {
    const store = new InMemoryGuardrailStore();
    const pausedEnv = makeEnv({ autoHealPaused: true });

    const autoHealDecision = await evaluateRemediationPolicy(
      {
        environment: pausedEnv,
        change: makeChange(),
        suspectScore: 98,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(autoHealDecision.effectiveMode).toBe("notify_only");
    expect(autoHealDecision.shouldAutoHeal).toBe(false);
    expect(autoHealDecision.allowOneClickApprove).toBe(false);
    expect(autoHealDecision.triggeredBreakers).toContain(
      "environment_auto_heal_paused"
    );

    const oneClickDecision = await evaluateRemediationPolicy(
      {
        environment: pausedEnv,
        change: makeChange(),
        suspectScore: 98,
        policy: makePolicy({ mode: "one_click" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(oneClickDecision.effectiveMode).toBe("one_click");
    expect(oneClickDecision.allowOneClickApprove).toBe(true);
    expect(oneClickDecision.shouldAutoHeal).toBe(false);
  });

  it("downgrades auto_heal to one_click when suspectScore < minConfidenceScore (and never upgrades a paused env)", async () => {
    const store = new InMemoryGuardrailStore();

    const belowThreshold = await evaluateRemediationPolicy(
      {
        environment: makeEnv({ autoHealPaused: false }),
        change: makeChange(),
        suspectScore: 79,
        policy: makePolicy({ mode: "auto_heal", minConfidenceScore: 80 }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(belowThreshold.effectiveMode).toBe("one_click");
    expect(belowThreshold.shouldAutoHeal).toBe(false);
    expect(belowThreshold.allowOneClickApprove).toBe(true);
    expect(belowThreshold.triggeredBreakers).toContain(
      "confidence_below_threshold"
    );

    // When also paused, it must stay notify_only (never upgrade back to one_click)
    const pausedAndBelow = await evaluateRemediationPolicy(
      {
        environment: makeEnv({ autoHealPaused: true }),
        change: makeChange(),
        suspectScore: 60,
        policy: makePolicy({ mode: "auto_heal", minConfidenceScore: 80 }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(pausedAndBelow.effectiveMode).toBe("notify_only");
    expect(pausedAndBelow.allowOneClickApprove).toBe(false);
  });

  it("enforces per-service per-environment sliding-window rate limits (max 2 per 60m)", async () => {
    const store = new InMemoryGuardrailStore();
    const env = makeEnv({ rateLimitMaxRollbacks: 2, rateLimitWindowMinutes: 60 });

    // Record 2 rollbacks within the last 20 minutes
    await store.recordAutoRollback(env.id, "checkout", 60, NOW_MS - 20 * 60_000);
    await store.recordAutoRollback(env.id, "checkout", 60, NOW_MS - 10 * 60_000);

    // 3rd attempt in same env + service is rate-limited
    const thirdBlocked = await evaluateRemediationPolicy(
      {
        environment: env,
        change: makeChange({ service: "checkout" }),
        suspectScore: 95,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(thirdBlocked.effectiveMode).toBe("notify_only");
    expect(thirdBlocked.shouldAutoHeal).toBe(false);
    expect(thirdBlocked.triggeredBreakers).toContain("rate_limit_exceeded");

    // Different service in same environment is unaffected
    const otherServiceAllowed = await evaluateRemediationPolicy(
      {
        environment: env,
        change: makeChange({ service: "billing" }),
        suspectScore: 95,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS,
      },
      store
    );
    expect(otherServiceAllowed.effectiveMode).toBe("auto_heal");
    expect(otherServiceAllowed.shouldAutoHeal).toBe(true);

    // After the oldest rollback ages past 60 minutes, automation re-opens
    const afterWindowExpires = await evaluateRemediationPolicy(
      {
        environment: env,
        change: makeChange({ service: "checkout" }),
        suspectScore: 95,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS + 41 * 60_000, // NOW_MS - 20m is now 61m old
      },
      store
    );
    expect(afterWindowExpires.effectiveMode).toBe("auto_heal");
    expect(afterWindowExpires.shouldAutoHeal).toBe(true);
  });

  it("enforces post-rollback health-check failure cooldown until expiration or manual clear", async () => {
    const store = new InMemoryGuardrailStore();
    const env = makeEnv({
      cooldownOnHealthCheckFailure: true,
      cooldownMinutes: 30,
    });

    await store.triggerCooldown(env.id, "checkout", 30, NOW_MS);

    const duringCooldown = await evaluateRemediationPolicy(
      {
        environment: env,
        change: makeChange({ service: "checkout" }),
        suspectScore: 100,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS + 10 * 60_000,
      },
      store
    );
    expect(duringCooldown.effectiveMode).toBe("notify_only");
    expect(duringCooldown.shouldAutoHeal).toBe(false);
    expect(duringCooldown.triggeredBreakers).toContain("service_in_cooldown");

    // After 30 minutes pass, cooldown expires
    const afterExpiry = await evaluateRemediationPolicy(
      {
        environment: env,
        change: makeChange({ service: "checkout" }),
        suspectScore: 100,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS + 30 * 60_000,
      },
      store
    );
    expect(afterExpiry.effectiveMode).toBe("auto_heal");

    // Manual clear also lifts cooldown immediately
    await store.triggerCooldown(env.id, "checkout", 30, NOW_MS);
    await store.clearCooldown(env.id, "checkout");
    const afterClear = await evaluateRemediationPolicy(
      {
        environment: env,
        change: makeChange({ service: "checkout" }),
        suspectScore: 100,
        policy: makePolicy({ mode: "auto_heal" }),
        nowMs: NOW_MS + 5 * 60_000,
      },
      store
    );
    expect(afterClear.effectiveMode).toBe("auto_heal");
  });
});
