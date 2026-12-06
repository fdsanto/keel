import { describe, expect, it } from "vitest";
import type { ChangeEvent, SymptomEvent } from "@/lib/adapters/types";
import { rankSuspects } from "@/lib/engine/ranker";

const BASE_TIME_MS = Date.parse("2026-12-06T12:00:00.000Z");

function isoMinutesBefore(minutes: number): string {
  return new Date(BASE_TIME_MS - minutes * 60_000).toISOString();
}

function makeSymptom(overrides: Partial<SymptomEvent> = {}): SymptomEvent {
  return {
    id: "sym-1",
    environmentId: "env-prod",
    externalId: "sentry-1001",
    source: "sentry",
    timestamp: new Date(BASE_TIME_MS).toISOString(),
    severity: "p0",
    service: "checkout",
    tenantId: "tenant-acme",
    title: "Checkout 500 spike in payment flow",
    errorRate: 0.42,
    rawUrl: "https://sentry.io/issues/1001",
    metadata: {},
    ...overrides,
  };
}

function makeChange(
  id: string,
  overrides: Partial<ChangeEvent> = {}
): ChangeEvent {
  return {
    id,
    environmentId: "env-prod",
    externalId: `ext-${id}`,
    source: "launchdarkly",
    timestamp: isoMinutesBefore(5),
    service: "checkout",
    tenantId: null,
    changeType: "feature_flag",
    summary: `Change ${id}`,
    diff: {},
    reversible: true,
    stateful: false,
    rollbackAction: "toggle_flag_off",
    rollbackPayload: { flagKey: `flag-${id}` },
    ...overrides,
  };
}

describe("rankSuspects (Correlation & Ranking Engine)", () => {
  it("computes exact additive scores for service match, tenant overlap, and exponential decay", () => {
    const symptom = makeSymptom({
      service: "checkout",
      tenantId: "tenant-acme",
    });

    const exactTenantImmediate = makeChange("chg-perfect", {
      service: "checkout",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(0),
    });

    const globalImmediate = makeChange("chg-global", {
      service: "checkout",
      tenantId: null,
      timestamp: isoMinutesBefore(0),
    });

    const differentTenantImmediate = makeChange("chg-other-tenant", {
      service: "checkout",
      tenantId: "tenant-globex",
      timestamp: isoMinutesBefore(0),
    });

    const otherServiceExactTenant = makeChange("chg-other-service", {
      service: "billing",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(0),
    });

    const ranked = rankSuspects(symptom, [
      otherServiceExactTenant,
      differentTenantImmediate,
      globalImmediate,
      exactTenantImmediate,
    ]);

    expect(ranked.map((r) => [r.changeEventId, r.score])).toEqual([
      ["chg-perfect", 100], // 40 + 35 + 25
      ["chg-global", 80], // 40 + 15 + 25
      ["chg-other-tenant", 65], // 40 + 0 + 25
      ["chg-other-service", 60], // 0 + 35 + 25
    ]);
  });

  it("applies strictly non-increasing exponential temporal decay across the 60-minute window", () => {
    const symptom = makeSymptom({ tenantId: null });
    const ages = [0, 5, 15, 30, 45, 60];
    const changes = ages.map((m) =>
      makeChange(`chg-${m}m`, {
        timestamp: isoMinutesBefore(m),
        tenantId: null,
      })
    );

    const ranked = rankSuspects(symptom, [...changes].reverse());

    expect(ranked.map((r) => r.changeEventId)).toEqual(
      ages.map((m) => `chg-${m}m`)
    );
    // Score at 0m is 40 + 15 + 25 = 80; at 60m is 40 + 15 + 3 = 58
    expect(ranked[0]?.score).toBe(80);
    expect(ranked[ranked.length - 1]?.score).toBeLessThan(ranked[0]!.score);
    for (let i = 1; i < ranked.length; i++) {
      expect(ranked[i]!.score).toBeLessThanOrEqual(ranked[i - 1]!.score);
    }
  });

  it("enforces hard environment isolation and excludes out-of-window events", () => {
    const prodSymptom = makeSymptom({ environmentId: "env-prod" });

    const stagingPerfectMatch = makeChange("chg-staging", {
      environmentId: "env-staging",
      service: "checkout",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(0),
    });
    const qaPerfectMatch = makeChange("chg-qa", {
      environmentId: "env-qa",
      service: "checkout",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(1),
    });
    const tooOld = makeChange("chg-61m", {
      timestamp: isoMinutesBefore(61),
    });
    const afterSymptom = makeChange("chg-future", {
      timestamp: isoMinutesBefore(-2),
    });
    const exactBoundary60m = makeChange("chg-60m", {
      timestamp: isoMinutesBefore(60),
    });

    const ranked = rankSuspects(prodSymptom, [
      stagingPerfectMatch,
      qaPerfectMatch,
      tooOld,
      afterSymptom,
      exactBoundary60m,
    ]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.changeEventId).toBe("chg-60m");
  });

  it("identifies the single culprit #1 inside a noisy multi-service / multi-tenant event stream", () => {
    const symptom = makeSymptom({
      service: "checkout",
      tenantId: "tenant-enterprise-42",
    });

    const noisyChanges: ChangeEvent[] = [
      // Unrelated services deployed right before the alert
      ...Array.from({ length: 8 }, (_, idx) =>
        makeChange(`noise-svc-${idx}`, {
          service: ["billing", "search", "auth", "notifications"][idx % 4]!,
          tenantId: null,
          changeType: "deployment",
          source: "argocd",
          timestamp: isoMinutesBefore(idx + 1),
        })
      ),
      // Other tenants on the same service
      ...Array.from({ length: 6 }, (_, idx) =>
        makeChange(`noise-tenant-${idx}`, {
          service: "checkout",
          tenantId: `tenant-other-${idx}`,
          changeType: "tenant_setting",
          source: "custom_webhook",
          timestamp: isoMinutesBefore(idx + 1),
        })
      ),
      // Older global deploy on checkout
      makeChange("noise-old-deploy", {
        service: "checkout",
        tenantId: null,
        changeType: "deployment",
        source: "argocd",
        timestamp: isoMinutesBefore(48),
      }),
      // Different environment identical match (must be ignored)
      makeChange("noise-staging-clone", {
        environmentId: "env-staging",
        service: "checkout",
        tenantId: "tenant-enterprise-42",
        changeType: "feature_flag",
        timestamp: isoMinutesBefore(1),
      }),
      // True culprit: tenant-targeted feature flag toggled 4m ago
      makeChange("culprit-flag", {
        service: "checkout",
        tenantId: "tenant-enterprise-42",
        changeType: "feature_flag",
        source: "launchdarkly",
        timestamp: isoMinutesBefore(4),
      }),
    ];

    const ranked = rankSuspects(symptom, noisyChanges);

    expect(ranked[0]?.changeEventId).toBe("culprit-flag");
    expect(ranked[0]!.score).toBeGreaterThanOrEqual(95);
    expect(ranked.some((s) => s.changeEventId === "noise-staging-clone")).toBe(
      false
    );
  });

  it("applies blast-radius tie-breaker to prioritize feature_flag and tenant_setting over deployment/infra within 10 points", () => {
    const symptom = makeSymptom({
      service: "checkout",
      tenantId: null,
    });

    // Global deployment 0m ago => 40 + 15 + 25 = 80
    const recentDeploy = makeChange("chg-deploy", {
      changeType: "deployment",
      source: "argocd",
      rollbackAction: "argocd_rollback",
      timestamp: isoMinutesBefore(0),
      tenantId: null,
      reversible: true,
    });

    // Global feature flag 14m ago => 40 + 15 + round(25 * 2^(-14/20)) = 40 + 15 + 15 = 70 (exact 10-pt gap)
    const olderFlag = makeChange("chg-flag", {
      changeType: "feature_flag",
      source: "launchdarkly",
      rollbackAction: "toggle_flag_off",
      timestamp: isoMinutesBefore(14),
      tenantId: null,
      reversible: true,
    });

    const ranked = rankSuspects(symptom, [recentDeploy, olderFlag]);

    expect(ranked[0]?.changeEventId).toBe("chg-flag");
    expect(ranked[0]?.score).toBe(70);
    expect(ranked[1]?.changeEventId).toBe("chg-deploy");
    expect(ranked[1]?.score).toBe(80);
    expect(
      ranked[0]?.reasons.some((r) => r.includes("Blast-radius tie-breaker"))
    ).toBe(true);
  });

  it("does NOT apply blast-radius tie-breaker when score difference exceeds 10 points", () => {
    const symptom = makeSymptom({
      service: "checkout",
      tenantId: null,
    });

    // Global deployment 0m ago => 80
    const recentDeploy = makeChange("chg-deploy", {
      changeType: "deployment",
      source: "argocd",
      timestamp: isoMinutesBefore(0),
      tenantId: null,
      reversible: true,
    });

    // Global feature flag 25m ago => 40 + 15 + 11 = 66 (14-pt gap > 10)
    const farOlderFlag = makeChange("chg-flag", {
      changeType: "feature_flag",
      source: "launchdarkly",
      timestamp: isoMinutesBefore(25),
      tenantId: null,
      reversible: true,
    });

    const ranked = rankSuspects(symptom, [farOlderFlag, recentDeploy]);

    expect(ranked[0]?.changeEventId).toBe("chg-deploy");
    expect(ranked[1]?.changeEventId).toBe("chg-flag");
  });

  it("does NOT let a non-reversible suspect win the blast-radius tie-breaker over a reversible suspect", () => {
    const symptom = makeSymptom({ service: "checkout", tenantId: null });

    const reversibleDeploy = makeChange("chg-deploy", {
      changeType: "deployment",
      source: "argocd",
      timestamp: isoMinutesBefore(0), // 80
      reversible: true,
    });

    const irreversibleFlag = makeChange("chg-flag-irrev", {
      changeType: "feature_flag",
      source: "launchdarkly",
      timestamp: isoMinutesBefore(8), // 74 (within 10 pts, but reversible=false)
      reversible: false,
    });

    const ranked = rankSuspects(symptom, [irreversibleFlag, reversibleDeploy]);

    expect(ranked[0]?.changeEventId).toBe("chg-deploy");
    expect(ranked[1]?.changeEventId).toBe("chg-flag-irrev");
  });

  it("is strictly permutation-invariant even in potential tie-breaker chain scenarios", () => {
    const symptom = makeSymptom({
      service: "checkout",
      tenantId: "tenant-acme",
    });

    // Scores:
    // deployHigh: 40 + 35 + 25 = 100
    // deployMid:  40 + 35 + 17 = 92 (within 10 of 100)
    // flagLow:    40 + 35 + 11 = 86 (within 10 of 92, NOT within 10 of 100!)
    const deployHigh = makeChange("a-deploy-high", {
      changeType: "deployment",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(0),
    });
    const deployMid = makeChange("b-deploy-mid", {
      changeType: "deployment",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(11),
    });
    const flagLow = makeChange("c-flag-low", {
      changeType: "feature_flag",
      tenantId: "tenant-acme",
      timestamp: isoMinutesBefore(24),
    });

    const permutations = [
      [deployHigh, deployMid, flagLow],
      [deployHigh, flagLow, deployMid],
      [deployMid, deployHigh, flagLow],
      [deployMid, flagLow, deployHigh],
      [flagLow, deployHigh, deployMid],
      [flagLow, deployMid, deployHigh],
    ];

    const baseline = rankSuspects(symptom, permutations[0]!).map(
      (s) => s.changeEventId
    );
    // deployHigh (100) must stay #1 (flagLow at 86 is 14 pts below 100),
    // then flagLow (86) beats deployMid (92) for #2 via tie-breaker (6 pts apart).
    expect(baseline).toEqual(["a-deploy-high", "c-flag-low", "b-deploy-mid"]);

    for (const perm of permutations.slice(1)) {
      expect(rankSuspects(symptom, perm).map((s) => s.changeEventId)).toEqual(
        baseline
      );
    }
  });
});
