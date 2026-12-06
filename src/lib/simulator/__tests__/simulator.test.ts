import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "@/lib/adapters/registry";
import type { Environment } from "@/lib/adapters/types";
import { ControlPlaneError } from "@/lib/control-plane/types";
import { InMemoryGuardrailStore } from "@/lib/engine/guardrail-store";
import { InMemoryKeelRepository } from "@/lib/ingest/in-memory-repository";
import { InMemoryHealthCheckScheduler } from "@/lib/queue/health-check";
import { runSimulatorScenario } from "@/lib/simulator/runner";
import { performIncidentAction } from "@/lib/timeline/service";

const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");

function makeEnv(slug: string, name: string): Environment {
  return {
    id: `env-${slug}`,
    name,
    slug,
    slackChannelId: `#keel-${slug}`,
    autoHealPaused: false,
    rateLimitMaxRollbacks: 2,
    rateLimitWindowMinutes: 60,
    cooldownOnHealthCheckFailure: true,
    cooldownMinutes: 30,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("Scenario Simulator & Incident Actions", () => {
  it("hard-blocks running simulator scenarios against production environments (403)", async () => {
    const repository = new InMemoryKeelRepository();
    const prod = makeEnv("prod", "Prod");
    repository.addEnvironment(prod);

    await expect(
      runSimulatorScenario(
        {
          environmentId: prod.id,
          scenarioId: "flag_vs_deploy_tiebreaker",
        },
        {
          repository,
          guardrailStore: new InMemoryGuardrailStore(),
          healthCheckScheduler: new InMemoryHealthCheckScheduler(),
          nowMs: NOW_MS,
        }
      )
    ).rejects.toMatchObject({ httpStatus: 403 });

    expect(repository.changeEvents).toHaveLength(0);
    expect(repository.incidents).toHaveLength(0);
  });

  it("runs flag_vs_deploy_tiebreaker in staging and ranks the feature flag #1 via blast-radius tie-breaker", async () => {
    const repository = new InMemoryKeelRepository();
    const staging = makeEnv("staging", "Staging");
    repository.addEnvironment(staging);
    repository.addActionPolicy({
      id: "pol-ld-staging",
      environmentId: staging.id,
      connectorType: "launchdarkly",
      actionName: "toggle_flag_off",
      mode: "auto_heal",
      minConfidenceScore: 70,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const scheduler = new InMemoryHealthCheckScheduler();
    const res = await runSimulatorScenario(
      {
        environmentId: staging.id,
        scenarioId: "flag_vs_deploy_tiebreaker",
      },
      {
        repository,
        guardrailStore: new InMemoryGuardrailStore(),
        healthCheckScheduler: scheduler,
        nowMs: NOW_MS,
      }
    );

    expect(res.dryRunRollbacks).toBe(true);
    expect(res.injectedChangesCount).toBe(10);
    expect(res.topSuspect?.changeType).toBe("feature_flag");
    expect(
      res.incident.rankedSuspects[0]?.reasons.some((r) =>
        r.includes("Blast-radius tie-breaker")
      )
    ).toBe(true);
    expect(res.rollback?.executed).toBe(true);
    expect(res.rollback?.success).toBe(true);
    expect(res.rollback?.message).toContain("Simulated dry-run");
    expect(repository.rollbackExecutions[0]?.triggeredBy).toBe(
      "simulator:auto_heal"
    );
    expect(scheduler.scheduled).toHaveLength(1);
  });

  it("runs tenant_setting_culprit in qa and isolates exact tenant match at score >= 95", async () => {
    const repository = new InMemoryKeelRepository();
    const qa = makeEnv("qa", "QA");
    repository.addEnvironment(qa);

    const res = await runSimulatorScenario(
      {
        environmentId: qa.id,
        scenarioId: "tenant_setting_culprit",
      },
      {
        repository,
        guardrailStore: new InMemoryGuardrailStore(),
        healthCheckScheduler: new InMemoryHealthCheckScheduler(),
        nowMs: NOW_MS,
      }
    );

    expect(res.topSuspect?.changeType).toBe("tenant_setting");
    expect(res.topSuspect?.tenantId).toBe("tenant-enterprise-42");
    expect(res.incident.rankedSuspects[0]!.score).toBeGreaterThanOrEqual(95);
    // Missing policy defaults to notify_only -> no rollback executed
    expect(res.policyDecision?.effectiveMode).toBe("notify_only");
    expect(res.rollback).toBeNull();
  });

  it("runs stateful_hard_block in staging and hard-blocks auto_heal down to notify_only", async () => {
    const repository = new InMemoryKeelRepository();
    const staging = makeEnv("staging", "Staging");
    repository.addEnvironment(staging);
    // Even if a stale DB row had auto_heal, engine circuit breaker still hard-blocks it
    repository.addActionPolicy({
      id: "pol-redis-stale",
      environmentId: staging.id,
      connectorType: "k8s_agent",
      actionName: "flush_redis_db",
      mode: "auto_heal",
      minConfidenceScore: 50,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const res = await runSimulatorScenario(
      {
        environmentId: staging.id,
        scenarioId: "stateful_hard_block",
      },
      {
        repository,
        guardrailStore: new InMemoryGuardrailStore(),
        healthCheckScheduler: new InMemoryHealthCheckScheduler(),
        nowMs: NOW_MS,
      }
    );

    expect(res.topSuspect?.stateful).toBe(true);
    expect(res.policyDecision?.effectiveMode).toBe("notify_only");
    expect(res.policyDecision?.shouldAutoHeal).toBe(false);
    expect(res.policyDecision?.triggeredBreakers).toContain(
      "stateful_change_blocked"
    );
    expect(res.rollback).toBeNull();
  });

  it("enforces ActionPolicy mode on manual Web UI approve_rollback and supports dismiss", async () => {
    const repository = new InMemoryKeelRepository();
    const staging = makeEnv("staging", "Staging");
    repository.addEnvironment(staging);

    const sim = await runSimulatorScenario(
      {
        environmentId: staging.id,
        scenarioId: "tenant_setting_culprit",
      },
      {
        repository,
        guardrailStore: new InMemoryGuardrailStore(),
        healthCheckScheduler: new InMemoryHealthCheckScheduler(),
        nowMs: NOW_MS,
      }
    );

    // Policy defaults to notify_only -> approve_rollback is rejected with 403
    await expect(
      performIncidentAction(
        {
          environmentId: staging.id,
          incidentId: sim.incident.id,
          action: "approve_rollback",
          changeEventId: sim.topSuspect!.id,
        },
        {
          repository,
          registry: new AdapterRegistry(),
          guardrailStore: new InMemoryGuardrailStore(),
          healthCheckScheduler: new InMemoryHealthCheckScheduler(),
          nowMs: NOW_MS,
        }
      )
    ).rejects.toThrow(ControlPlaneError);

    // Dismissing transitions incident cleanly to dismissed
    const dismissed = await performIncidentAction(
      {
        environmentId: staging.id,
        incidentId: sim.incident.id,
        action: "dismiss",
      },
      {
        repository,
        registry: new AdapterRegistry(),
        guardrailStore: new InMemoryGuardrailStore(),
        healthCheckScheduler: new InMemoryHealthCheckScheduler(),
        nowMs: NOW_MS,
      }
    );
    expect(dismissed.incident.status).toBe("dismissed");
    expect(dismissed.incident.resolvedAt).not.toBeNull();
  });
});
