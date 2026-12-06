import { describe, expect, it, vi } from "vitest";
import { LaunchDarklyRollbackExecutor } from "@/lib/adapters/launchdarkly";
import { AdapterRegistry } from "@/lib/adapters/registry";
import {
  buildHealthCheckSlackBlocks,
  buildIncidentSlackBlocks,
  computeSlackSignature,
  handleSlackInteraction,
  SLACK_ACTION_APPROVE_ROLLBACK,
  SLACK_ACTION_DISMISS_INCIDENT,
  SlackApiNotifier,
  verifySlackSignature,
} from "@/lib/adapters/slack";
import type { Environment } from "@/lib/adapters/types";
import { encryptJson, encryptSecret } from "@/lib/crypto";
import { InMemoryGuardrailStore } from "@/lib/engine/guardrail-store";
import { handleSevereSymptom } from "@/lib/engine/orchestrator";
import { InMemoryKeelRepository } from "@/lib/ingest/in-memory-repository";
import {
  InMemoryHealthCheckScheduler,
  runPostRollbackHealthCheck,
} from "@/lib/queue/health-check";

const TEST_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SLACK_SIGNING_SECRET = "slack_prod_signing_secret_123";
const SLACK_BOT_TOKEN = "xoxb-prod-bot-token";
const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");
const NOW_SEC = Math.floor(NOW_MS / 1000);

function createSlackHarness() {
  const repository = new InMemoryKeelRepository();
  const guardrailStore = new InMemoryGuardrailStore();
  const healthCheckScheduler = new InMemoryHealthCheckScheduler();
  const ldFetch = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), { status: 200 })
  );

  const registry = new AdapterRegistry();
  registry.registerRollbackExecutor(
    new LaunchDarklyRollbackExecutor({ fetchImpl: ldFetch })
  );

  const prodEnv: Environment = {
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
  };
  repository.addEnvironment(prodEnv);

  repository.addConnectorConfig({
    id: "cfg-slack-prod",
    environmentId: prodEnv.id,
    connectorType: "slack",
    enabled: true,
    webhookSecretEncrypted: encryptSecret("unused", TEST_KEY),
    credentials: {
      ciphertext: encryptJson(
        {
          botToken: SLACK_BOT_TOKEN,
          signingSecret: SLACK_SIGNING_SECRET,
        },
        TEST_KEY
      ),
      keyVersion: 1,
    },
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  repository.addConnectorConfig({
    id: "cfg-ld-prod",
    environmentId: prodEnv.id,
    connectorType: "launchdarkly",
    enabled: true,
    webhookSecretEncrypted: encryptSecret("whsec_ld", TEST_KEY),
    credentials: {
      ciphertext: encryptJson(
        {
          apiKey: "api-ld-token",
          projectKey: "commerce",
          environmentKey: "production",
        },
        TEST_KEY
      ),
      keyVersion: 1,
    },
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  return {
    repository,
    guardrailStore,
    healthCheckScheduler,
    registry,
    ldFetch,
    prodEnv,
  };
}

describe("Slack Adapter, Block Kit Cards & Interactive Actions", () => {
  it("verifies Slack v0 HMAC signature and rejects stale timestamps (>5m replay)", () => {
    const rawBody = "payload=%7B%22type%22%3A%22block_actions%22%7D";
    const sig = computeSlackSignature(rawBody, NOW_SEC, SLACK_SIGNING_SECRET);

    const validHeaders = new Headers({
      "x-slack-request-timestamp": String(NOW_SEC),
      "x-slack-signature": sig,
    });
    expect(
      verifySlackSignature(rawBody, validHeaders, SLACK_SIGNING_SECRET, NOW_SEC)
    ).toBe(true);

    // Tampered body fails
    expect(
      verifySlackSignature(
        `${rawBody}&x=1`,
        validHeaders,
        SLACK_SIGNING_SECRET,
        NOW_SEC
      )
    ).toBe(false);

    // 6-minute-old replay fails even with mathematically valid signature
    const staleTs = NOW_SEC - 360;
    const staleHeaders = new Headers({
      "x-slack-request-timestamp": String(staleTs),
      "x-slack-signature": computeSlackSignature(
        rawBody,
        staleTs,
        SLACK_SIGNING_SECRET
      ),
    });
    expect(
      verifySlackSignature(rawBody, staleHeaders, SLACK_SIGNING_SECRET, NOW_SEC)
    ).toBe(false);
  });

  it("renders interactive buttons only for one_click mode and builds health-check thread blocks", () => {
    const h = createSlackHarness();
    const symptom = {
      id: "sym-1",
      environmentId: "env-prod",
      externalId: "s1",
      source: "sentry",
      timestamp: new Date(NOW_MS).toISOString(),
      severity: "p0" as const,
      service: "checkout",
      tenantId: null,
      title: "Checkout 500 spike",
      errorRate: 0.4,
      rawUrl: null,
      metadata: {},
    };
    const change = {
      id: "chg-1",
      environmentId: "env-prod",
      externalId: "c1",
      source: "launchdarkly",
      timestamp: new Date(NOW_MS - 120_000).toISOString(),
      service: "checkout",
      tenantId: null,
      changeType: "feature_flag" as const,
      summary: "Enabled flag v2",
      diff: {},
      reversible: true,
      stateful: false,
      rollbackAction: "toggle_flag_off",
      rollbackPayload: { flagKey: "flag-v2" },
    };
    const incident = {
      id: "inc-1",
      environmentId: "env-prod",
      symptomEventId: "sym-1",
      status: "open" as const,
      rankedSuspects: [{ changeEventId: "chg-1", score: 88, reasons: [] }],
      verificationStatus: "skipped" as const,
      slackThreadTs: null,
      executedRollbackId: null,
      createdAt: new Date(NOW_MS).toISOString(),
      resolvedAt: null,
    };

    const oneClickCard = buildIncidentSlackBlocks({
      environment: h.prodEnv,
      symptom,
      incident,
      topSuspect: change,
      topScore: 88,
      topReasons: ["Service match (+40)"],
      policyDecision: {
        configuredMode: "one_click",
        effectiveMode: "one_click",
        shouldAutoHeal: false,
        allowOneClickApprove: true,
        shouldNotify: true,
        canExecuteRollback: true,
        triggeredBreakers: [],
        reasons: [],
        allowedApproverGroup: "S_ONCALL",
      },
      rollback: null,
    });
    expect(oneClickCard.blocks.some((b) => b.type === "actions")).toBe(true);

    const notifyCard = buildIncidentSlackBlocks({
      environment: h.prodEnv,
      symptom,
      incident,
      topSuspect: change,
      topScore: 88,
      topReasons: ["Service match (+40)"],
      policyDecision: {
        configuredMode: "notify_only",
        effectiveMode: "notify_only",
        shouldAutoHeal: false,
        allowOneClickApprove: false,
        shouldNotify: true,
        canExecuteRollback: true,
        triggeredBreakers: [],
        reasons: [],
        allowedApproverGroup: null,
      },
      rollback: null,
    });
    expect(notifyCard.blocks.some((b) => b.type === "actions")).toBe(false);

    const hcFailed = buildHealthCheckSlackBlocks({
      environment: h.prodEnv,
      service: "checkout",
      outcome: {
        healthy: false,
        cooldownTriggered: true,
        reason: "New P0 observed",
      },
    });
    expect(hcFailed.text).toContain("FAILED");
    expect(hcFailed.text).toContain("cooldown");
  });

  it("enforces X-Slack-Signature and allowedApproverGroup on 1-click Slack rollback approval", async () => {
    const h = createSlackHarness();
    h.repository.addActionPolicy({
      id: "pol-ld",
      environmentId: h.prodEnv.id,
      connectorType: "launchdarkly",
      actionName: "toggle_flag_off",
      mode: "one_click",
      minConfidenceScore: 80,
      allowedApproverGroup: "S_SRE_ONCALL",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const { event: change } = await h.repository.insertChangeEvent({
      environmentId: h.prodEnv.id,
      externalId: "ld-1",
      source: "launchdarkly",
      timestamp: new Date(NOW_MS - 120_000).toISOString(),
      service: "checkout",
      tenantId: "tenant-acme",
      changeType: "feature_flag",
      summary: "Enabled risky flag",
      diff: {},
      reversible: true,
      stateful: false,
      rollbackAction: "toggle_flag_off",
      rollbackPayload: {
        projectKey: "commerce",
        environmentKey: "production",
        flagKey: "risky-flag",
      },
    });
    const { event: symptom } = await h.repository.insertSymptomEvent({
      environmentId: h.prodEnv.id,
      externalId: "s-1",
      source: "sentry",
      timestamp: new Date(NOW_MS).toISOString(),
      severity: "p0",
      service: "checkout",
      tenantId: "tenant-acme",
      title: "Checkout outage",
      errorRate: 0.5,
      rawUrl: null,
      metadata: {},
    });
    const incident = await h.repository.createIncident({
      environmentId: h.prodEnv.id,
      symptomEventId: symptom!.id,
      rankedSuspects: [
        { changeEventId: change!.id, score: 98, reasons: ["Service match"] },
      ],
    });

    const slackGroupFetch = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ ok: true, users: ["U_ONCALL_ALICE"] }),
          { status: 200 }
        )
    );

    const buildSignedRequest = (userId: string, actionId: string) => {
      const payload = JSON.stringify({
        type: "block_actions",
        user: { id: userId },
        actions: [
          {
            action_id: actionId,
            value: JSON.stringify({
              environmentId: h.prodEnv.id,
              incidentId: incident.id,
              changeEventId: change!.id,
            }),
          },
        ],
      });
      const rawBody = new URLSearchParams({ payload }).toString();
      const headers = new Headers({
        "x-slack-request-timestamp": String(NOW_SEC),
        "x-slack-signature": computeSlackSignature(
          rawBody,
          NOW_SEC,
          SLACK_SIGNING_SECRET
        ),
      });
      return { rawBody, headers };
    };

    // 1. Unauthorized user NOT in S_SRE_ONCALL is rejected ephemerally without executing rollback
    const unauthReq = buildSignedRequest(
      "U_RANDOM_BOB",
      SLACK_ACTION_APPROVE_ROLLBACK
    );
    const unauthRes = await handleSlackInteraction(
      unauthReq.rawBody,
      unauthReq.headers,
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_KEY,
        fetchImpl: slackGroupFetch,
        nowMs: NOW_MS,
      }
    );
    expect(unauthRes.httpStatus).toBe(200);
    expect(unauthRes.body.response_type).toBe("ephemeral");
    expect(String(unauthRes.body.text)).toContain("Unauthorized");
    expect(h.ldFetch).not.toHaveBeenCalled();

    // 2. Authorized SRE executes rollback cleanly
    const authReq = buildSignedRequest(
      "U_ONCALL_ALICE",
      SLACK_ACTION_APPROVE_ROLLBACK
    );
    const authRes = await handleSlackInteraction(
      authReq.rawBody,
      authReq.headers,
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_KEY,
        fetchImpl: slackGroupFetch,
        nowMs: NOW_MS,
      }
    );
    expect(authRes.httpStatus).toBe(200);
    expect(String(authRes.body.text)).toContain("approved by <@U_ONCALL_ALICE>");
    expect(h.ldFetch).toHaveBeenCalledTimes(1);
    expect(h.repository.incidents[0]?.status).toBe("rolled_back");
    expect(h.healthCheckScheduler.scheduled).toHaveLength(1);

    // 3. Dismiss action works cleanly on a separate open incident
    const inc2 = await h.repository.createIncident({
      environmentId: h.prodEnv.id,
      symptomEventId: symptom!.id,
      rankedSuspects: [],
    });
    const dismissPayload = JSON.stringify({
      type: "block_actions",
      user: { id: "U_ONCALL_ALICE" },
      actions: [
        {
          action_id: SLACK_ACTION_DISMISS_INCIDENT,
          value: JSON.stringify({
            environmentId: h.prodEnv.id,
            incidentId: inc2.id,
          }),
        },
      ],
    });
    const dismissBody = new URLSearchParams({
      payload: dismissPayload,
    }).toString();
    const dismissRes = await handleSlackInteraction(
      dismissBody,
      new Headers({
        "x-slack-request-timestamp": String(NOW_SEC),
        "x-slack-signature": computeSlackSignature(
          dismissBody,
          NOW_SEC,
          SLACK_SIGNING_SECRET
        ),
      }),
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_KEY,
        nowMs: NOW_MS,
      }
    );
    expect(dismissRes.httpStatus).toBe(200);
    expect(
      (await h.repository.findIncidentById(h.prodEnv.id, inc2.id))?.status
    ).toBe("dismissed");
  });

  it("posts Slack incident card and follows up in the same thread_ts after the 5-minute health check", async () => {
    const h = createSlackHarness();
    h.repository.addActionPolicy({
      id: "pol-ld-auto",
      environmentId: h.prodEnv.id,
      connectorType: "launchdarkly",
      actionName: "toggle_flag_off",
      mode: "auto_heal",
      minConfidenceScore: 80,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const slackFetch = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true, ts: "1765022400.000100" }), {
          status: 200,
        })
    );
    const slackNotifier = new SlackApiNotifier({
      repository: h.repository,
      encryptionKey: TEST_KEY,
      fetchImpl: slackFetch,
    });

    await h.repository.insertChangeEvent({
      environmentId: h.prodEnv.id,
      externalId: "ld-thread-1",
      source: "launchdarkly",
      timestamp: new Date(NOW_MS - 60_000).toISOString(),
      service: "checkout",
      tenantId: "tenant-acme",
      changeType: "feature_flag",
      summary: "Enabled new-checkout",
      diff: {},
      reversible: true,
      stateful: false,
      rollbackAction: "toggle_flag_off",
      rollbackPayload: {
        projectKey: "commerce",
        environmentKey: "production",
        flagKey: "new-checkout",
      },
    });
    const { event: symptom } = await h.repository.insertSymptomEvent({
      environmentId: h.prodEnv.id,
      externalId: "sym-thread-1",
      source: "sentry",
      timestamp: new Date(NOW_MS).toISOString(),
      severity: "p0",
      service: "checkout",
      tenantId: "tenant-acme",
      title: "Checkout outage",
      errorRate: 0.5,
      rawUrl: null,
      metadata: {},
    });

    const result = await handleSevereSymptom(h.prodEnv, symptom!, {
      repository: h.repository,
      registry: h.registry,
      guardrailStore: h.guardrailStore,
      healthCheckScheduler: h.healthCheckScheduler,
      slackNotifier,
      encryptionKey: TEST_KEY,
      nowMs: NOW_MS,
    });

    expect(result.incident.slackThreadTs).toBe("1765022400.000100");
    expect(slackFetch).toHaveBeenCalledTimes(1);

    const job = h.healthCheckScheduler.scheduled[0]!.job;
    await runPostRollbackHealthCheck(job, {
      repository: h.repository,
      guardrailStore: h.guardrailStore,
      slackNotifier,
      nowMs: NOW_MS + 5 * 60_000,
    });

    expect(slackFetch).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String(slackFetch.mock.calls[1]![1]?.body));
    expect(secondBody.thread_ts).toBe("1765022400.000100");
    expect(secondBody.text).toContain("PASSED");
  });
});
