import { describe, expect, it, vi } from "vitest";
import {
  CustomWebhookChangeAdapter,
  CustomWebhookRollbackExecutor,
} from "@/lib/adapters/custom-webhook";
import {
  LaunchDarklyChangeAdapter,
  LaunchDarklyRollbackExecutor,
} from "@/lib/adapters/launchdarkly";
import { AdapterRegistry } from "@/lib/adapters/registry";
import { SentrySymptomAdapter } from "@/lib/adapters/sentry";
import type { Environment } from "@/lib/adapters/types";
import {
  computeHmacSha256Hex,
  encryptJson,
  encryptSecret,
} from "@/lib/crypto";
import { InMemoryGuardrailStore } from "@/lib/engine/guardrail-store";
import { InMemoryKeelRepository } from "@/lib/ingest/in-memory-repository";
import { ingestWebhook } from "@/lib/ingest/pipeline";
import {
  DEFAULT_HEALTH_CHECK_DELAY_MS,
  InMemoryHealthCheckScheduler,
  runPostRollbackHealthCheck,
} from "@/lib/queue/health-check";

const TEST_ENCRYPTION_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const PROD_SENTRY_SECRET = "whsec_prod_sentry";
const PROD_LD_SECRET = "whsec_prod_ld";
const PROD_CUSTOM_SECRET = "whsec_prod_custom";
const STAGING_LD_SECRET = "whsec_staging_ld";

function createTestHarness() {
  const repository = new InMemoryKeelRepository();
  const guardrailStore = new InMemoryGuardrailStore();
  const healthCheckScheduler = new InMemoryHealthCheckScheduler();
  const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const registry = new AdapterRegistry();
  registry.registerSymptomAdapter(new SentrySymptomAdapter());
  registry.registerChangeAdapter(new LaunchDarklyChangeAdapter());
  registry.registerRollbackExecutor(
    new LaunchDarklyRollbackExecutor({ fetchImpl: mockFetch })
  );
  registry.registerChangeAdapter(new CustomWebhookChangeAdapter());
  registry.registerRollbackExecutor(
    new CustomWebhookRollbackExecutor({ fetchImpl: mockFetch })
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

  const stagingEnv: Environment = {
    ...prodEnv,
    id: "env-staging",
    name: "Staging",
    slug: "staging",
    slackChannelId: "#keel-staging",
  };

  repository.addEnvironment(prodEnv);
  repository.addEnvironment(stagingEnv);

  repository.addConnectorConfig({
    id: "cfg-prod-sentry",
    environmentId: prodEnv.id,
    connectorType: "sentry",
    enabled: true,
    webhookSecretEncrypted: encryptSecret(
      PROD_SENTRY_SECRET,
      TEST_ENCRYPTION_KEY
    ),
    credentials: {},
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  repository.addConnectorConfig({
    id: "cfg-prod-ld",
    environmentId: prodEnv.id,
    connectorType: "launchdarkly",
    enabled: true,
    webhookSecretEncrypted: encryptSecret(PROD_LD_SECRET, TEST_ENCRYPTION_KEY),
    credentials: {
      ciphertext: encryptJson(
        {
          apiKey: "api-prod-ld-token",
          projectKey: "commerce",
          environmentKey: "production",
        },
        TEST_ENCRYPTION_KEY
      ),
      keyVersion: 1,
    },
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  repository.addConnectorConfig({
    id: "cfg-prod-custom",
    environmentId: prodEnv.id,
    connectorType: "custom_webhook",
    enabled: true,
    webhookSecretEncrypted: encryptSecret(
      PROD_CUSTOM_SECRET,
      TEST_ENCRYPTION_KEY
    ),
    credentials: {
      ciphertext: encryptJson(
        { outboundSigningSecret: "whsec_outbound_prod" },
        TEST_ENCRYPTION_KEY
      ),
      keyVersion: 1,
    },
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  repository.addConnectorConfig({
    id: "cfg-staging-ld",
    environmentId: stagingEnv.id,
    connectorType: "launchdarkly",
    enabled: true,
    webhookSecretEncrypted: encryptSecret(
      STAGING_LD_SECRET,
      TEST_ENCRYPTION_KEY
    ),
    credentials: {},
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  // ServiceAlias: Sentry reports "checkout-prod", canonical service is "checkout"
  repository.addServiceAlias({
    environmentId: prodEnv.id,
    source: "sentry",
    externalName: "checkout-prod",
    canonicalService: "checkout",
  });

  return {
    repository,
    registry,
    guardrailStore,
    healthCheckScheduler,
    mockFetch,
    prodEnv,
    stagingEnv,
  };
}

describe("Webhook Ingestion Pipeline & Closed-Loop Remediation", () => {
  it("rejects invalid HMAC signatures with 401 and logs invalid_hmac for Auth Error monitoring", async () => {
    const h = createTestHarness();
    const rawBody = JSON.stringify({
      action: "triggered",
      data: { event: { event_id: "e1", project_slug: "checkout-prod" } },
    });

    const response = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "sentry",
        rawBody,
        headers: new Headers({
          "sentry-hook-signature": computeHmacSha256Hex(rawBody, "wrong-secret"),
        }),
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
      }
    );

    expect(response.httpStatus).toBe(401);
    expect(response.body.status).toBe("invalid_hmac");
    expect(h.repository.symptomEvents).toHaveLength(0);
    expect(h.repository.deliveryLogs).toHaveLength(1);
    expect(h.repository.deliveryLogs[0]).toMatchObject({
      environmentId: "env-prod",
      source: "sentry",
      status: "invalid_hmac",
      httpStatus: 401,
    });
  });

  it("enforces hard environment isolation: staging secret cannot authenticate against prod", async () => {
    const h = createTestHarness();
    const rawBody = JSON.stringify({
      _id: "ld-cross-env-1",
      date: Date.parse("2026-12-06T11:55:00.000Z"),
      accesses: [
        {
          action: "updateOn",
          resource: "proj/commerce:env/staging:flag/beta-flag",
        },
      ],
      target: { tags: ["service:checkout"] },
    });

    const response = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "launchdarkly",
        rawBody,
        headers: new Headers({
          "x-ld-signature": computeHmacSha256Hex(rawBody, STAGING_LD_SECRET),
        }),
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
      }
    );

    expect(response.httpStatus).toBe(401);
    expect(h.repository.changeEvents).toHaveLength(0);
  });

  it("runs full closed loop: LaunchDarkly change -> Sentry P0 (aliased) -> auto_heal rollback -> 5-min health check resolves incident", async () => {
    const h = createTestHarness();
    h.repository.addActionPolicy({
      id: "pol-ld-prod",
      environmentId: "env-prod",
      connectorType: "launchdarkly",
      actionName: "toggle_flag_off",
      mode: "auto_heal",
      minConfidenceScore: 80,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const tChange = Date.parse("2026-12-06T11:57:00.000Z");
    const tSymptom = Date.parse("2026-12-06T12:00:00.000Z");

    // 1. Ingest LaunchDarkly flag change
    const ldBody = JSON.stringify({
      _id: "ld-evt-checkout-1",
      date: tChange,
      title: "Enabled express-checkout-v2 for tenant-acme",
      accesses: [
        {
          action: "updateOn",
          resource: "proj/commerce:env/production:flag/express-checkout-v2",
        },
      ],
      target: {
        tags: ["service:checkout"],
        tenantId: "tenant-acme",
      },
    });

    const ldRes = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "launchdarkly",
        rawBody: ldBody,
        headers: new Headers({
          "x-ld-signature": computeHmacSha256Hex(ldBody, PROD_LD_SECRET),
        }),
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
        nowMs: tChange,
      }
    );

    expect(ldRes.httpStatus).toBe(200);
    expect(ldRes.body.eventType).toBe("change");
    expect(ldRes.body.resolvedService).toBe("checkout");

    // 2. Ingest Sentry P0 symptom with vendor name "checkout-prod" (resolved via ServiceAlias -> "checkout")
    const sentryBody = JSON.stringify({
      action: "triggered",
      data: {
        event: {
          event_id: "sentry-p0-checkout-1",
          title: "Checkout 500 spike",
          level: "fatal",
          datetime: new Date(tSymptom).toISOString(),
          project_slug: "checkout-prod",
          tags: [
            ["service", "checkout-prod"],
            ["tenant_id", "tenant-acme"],
          ],
        },
      },
    });
    const sentryHeaders = new Headers({
      "sentry-hook-signature": computeHmacSha256Hex(
        sentryBody,
        PROD_SENTRY_SECRET
      ),
    });

    const sentryRes = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "sentry",
        rawBody: sentryBody,
        headers: sentryHeaders,
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
        nowMs: tSymptom,
      }
    );

    expect(sentryRes.httpStatus).toBe(200);
    expect(sentryRes.body).toMatchObject({
      status: "ok",
      eventType: "symptom",
      resolvedService: "checkout",
      incidentStatus: "rolled_back",
      effectivePolicyMode: "auto_heal",
      rollbackExecuted: true,
      rollbackSuccess: true,
    });
    expect(h.mockFetch).toHaveBeenCalledTimes(1);
    expect(h.repository.incidents).toHaveLength(1);
    expect(h.repository.rollbackExecutions).toHaveLength(1);
    expect(h.healthCheckScheduler.scheduled).toHaveLength(1);
    expect(h.healthCheckScheduler.scheduled[0]?.delayMs).toBe(
      DEFAULT_HEALTH_CHECK_DELAY_MS
    );

    // 3. Replaying the exact same Sentry webhook must return 200 duplicate without re-triggering correlation or rollback
    const duplicateRes = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "sentry",
        rawBody: sentryBody,
        headers: sentryHeaders,
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
        nowMs: tSymptom + 5_000,
      }
    );
    expect(duplicateRes.httpStatus).toBe(200);
    expect(duplicateRes.body.status).toBe("duplicate");
    expect(duplicateRes.body.idempotent).toBe(true);
    expect(h.repository.incidents).toHaveLength(1);
    expect(h.mockFetch).toHaveBeenCalledTimes(1);

    // 4. Execute scheduled 5-minute health check with no new symptoms -> incident resolved!
    const scheduledJob = h.healthCheckScheduler.scheduled[0]!.job;
    const hcOutcome = await runPostRollbackHealthCheck(scheduledJob, {
      repository: h.repository,
      guardrailStore: h.guardrailStore,
      nowMs: tSymptom + DEFAULT_HEALTH_CHECK_DELAY_MS,
    });

    expect(hcOutcome.healthy).toBe(true);
    expect(hcOutcome.cooldownTriggered).toBe(false);
    expect(h.repository.incidents[0]?.status).toBe("resolved");
    expect(h.repository.incidents[0]?.resolvedAt).not.toBeNull();
    expect(h.repository.rollbackExecutions[0]?.healthCheckStatus).toBe("passed");
  });

  it("triggers cooldown when 5-minute health check fails, locking subsequent auto-heal attempts to notify_only", async () => {
    const h = createTestHarness();
    h.repository.addActionPolicy({
      id: "pol-custom-prod",
      environmentId: "env-prod",
      connectorType: "custom_webhook",
      actionName: "revert_tenant_setting",
      mode: "auto_heal",
      minConfidenceScore: 80,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const t0 = Date.parse("2026-12-06T12:00:00.000Z");

    // 1. Custom webhook change event
    const customBody = JSON.stringify({
      externalId: "tenant-cfg-1",
      service: "checkout",
      tenantId: "tenant-acme",
      timestamp: new Date(t0 - 2 * 60_000).toISOString(),
      changeType: "tenant_setting",
      summary: "Switched tax engine to experimental-v2",
      reversible: true,
      stateful: false,
      rollbackAction: "revert_tenant_setting",
      rollbackPayload: {
        rollbackWebhookUrl: "https://api.myapp.com/internal/tenant-rollback",
        body: { tenantId: "tenant-acme", taxEngine: "v1" },
      },
    });

    const changeRes = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "custom_webhook",
        rawBody: customBody,
        headers: new Headers({
          "x-keel-signature": `sha256=${computeHmacSha256Hex(customBody, PROD_CUSTOM_SECRET)}`,
        }),
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
        nowMs: t0 - 2 * 60_000,
      }
    );
    expect(changeRes.httpStatus).toBe(200);

    // 2. First P0 triggers auto_heal rollback
    const p0Body1 = JSON.stringify({
      action: "triggered",
      data: {
        event: {
          event_id: "sentry-p0-first",
          title: "Tax calculation failure",
          level: "fatal",
          datetime: new Date(t0).toISOString(),
          project_slug: "checkout-prod",
          tags: [
            ["service", "checkout-prod"],
            ["tenant_id", "tenant-acme"],
          ],
        },
      },
    });
    const firstRes = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "sentry",
        rawBody: p0Body1,
        headers: new Headers({
          "sentry-hook-signature": computeHmacSha256Hex(
            p0Body1,
            PROD_SENTRY_SECRET
          ),
        }),
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
        nowMs: t0,
      }
    );
    expect(firstRes.body.rollbackExecuted).toBe(true);
    expect(firstRes.body.rollbackSuccess).toBe(true);

    // 3. Symptom persists: another P0 arrives 2 minutes AFTER the rollback
    await h.repository.insertSymptomEvent({
      environmentId: "env-prod",
      externalId: "sentry-p0-persisted",
      source: "sentry",
      timestamp: new Date(t0 + 2 * 60_000).toISOString(),
      severity: "p0",
      service: "checkout",
      tenantId: "tenant-acme",
      title: "Tax calculation STILL failing",
      errorRate: 0.4,
      rawUrl: null,
      metadata: {},
    });

    // 4. 5-minute health check runs -> FAILS and triggers cooldown!
    const scheduledJob = h.healthCheckScheduler.scheduled[0]!.job;
    const hcOutcome = await runPostRollbackHealthCheck(scheduledJob, {
      repository: h.repository,
      guardrailStore: h.guardrailStore,
      nowMs: t0 + 5 * 60_000,
    });
    expect(hcOutcome.healthy).toBe(false);
    expect(hcOutcome.cooldownTriggered).toBe(true);
    expect(h.repository.rollbackExecutions[0]?.healthCheckStatus).toBe("failed");

    // 5. Subsequent P0 3 minutes later (still within 30m cooldown) is downgraded to notify_only!
    const p0Body2 = JSON.stringify({
      action: "triggered",
      data: {
        event: {
          event_id: "sentry-p0-during-cooldown",
          title: "Checkout failure during cooldown",
          level: "fatal",
          datetime: new Date(t0 + 8 * 60_000).toISOString(),
          project_slug: "checkout-prod",
          tags: [
            ["service", "checkout-prod"],
            ["tenant_id", "tenant-acme"],
          ],
        },
      },
    });
    const cooldownRes = await ingestWebhook(
      {
        envSlug: "prod",
        connectorParam: "sentry",
        rawBody: p0Body2,
        headers: new Headers({
          "sentry-hook-signature": computeHmacSha256Hex(
            p0Body2,
            PROD_SENTRY_SECRET
          ),
        }),
      },
      {
        repository: h.repository,
        registry: h.registry,
        guardrailStore: h.guardrailStore,
        healthCheckScheduler: h.healthCheckScheduler,
        encryptionKey: TEST_ENCRYPTION_KEY,
        nowMs: t0 + 8 * 60_000,
      }
    );

    expect(cooldownRes.httpStatus).toBe(200);
    expect(cooldownRes.body.effectivePolicyMode).toBe("notify_only");
    expect(cooldownRes.body.rollbackExecuted).toBe(false);
    expect(h.mockFetch).toHaveBeenCalledTimes(1); // Never executed a second rollback!
  });
});
