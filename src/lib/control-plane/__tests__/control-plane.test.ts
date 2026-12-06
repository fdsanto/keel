import { describe, expect, it } from "vitest";
import { listAllCatalogActions } from "@/lib/adapters/catalog";
import { InMemoryControlPlaneStore } from "@/lib/control-plane/in-memory-store";
import {
  ControlPlaneService,
  MASKED_CREDENTIAL_PLACEHOLDER,
} from "@/lib/control-plane/service";
import { ControlPlaneError } from "@/lib/control-plane/types";
import { decryptJson } from "@/lib/crypto";

const TEST_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function createService() {
  const store = new InMemoryControlPlaneStore();
  const service = new ControlPlaneService(store, TEST_KEY);
  return { store, service };
}

describe("ControlPlaneService", () => {
  it("auto-seeds default notify_only policies on environment creation and enforces unique slugs", async () => {
    const { service } = createService();
    const env = await service.createEnvironment({
      name: "Production",
      slug: "prod",
      slackChannelId: "#prod-incidents",
    });

    const matrix = await service.listPolicyMatrix(env.id);
    expect(matrix).toHaveLength(listAllCatalogActions().length);
    expect(matrix.every((row) => row.mode === "notify_only")).toBe(true);
    expect(matrix.every((row) => row.minConfidenceScore === 80)).toBe(true);

    await expect(
      service.createEnvironment({
        name: "Prod Copy",
        slug: "prod",
        slackChannelId: null,
      })
    ).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("masks credentials in GET responses and preserves untouched encrypted fields on partial updates", async () => {
    const { store, service } = createService();
    const env = await service.createEnvironment({
      name: "Prod",
      slug: "prod",
      slackChannelId: "#prod-incidents",
    });

    const saved = await service.saveConnectorConfig(env.id, "launchdarkly", {
      enabled: true,
      credentials: {
        apiKey: "api-super-secret-ld-key",
        projectKey: "commerce",
        environmentKey: "production",
      },
    });

    // Summary never exposes raw credentials or webhook secret
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain("api-super-secret-ld-key");
    expect(serialized).not.toContain("whsec_");
    expect(saved.configuredCredentialFields.sort()).toEqual([
      "apiKey",
      "environmentKey",
      "projectKey",
    ]);
    expect(saved.status).toBe("connected");
    expect(saved.hasWebhookSecret).toBe(true);

    // Updating only projectKey (and sending masked placeholder for apiKey) keeps apiKey intact
    await service.saveConnectorConfig(env.id, "launchdarkly", {
      enabled: true,
      credentials: {
        apiKey: MASKED_CREDENTIAL_PLACEHOLDER,
        projectKey: "checkout-v2",
      },
    });

    const stored = await store.findConnectorConfig(env.id, "launchdarkly");
    expect(stored).not.toBeNull();
    expect("ciphertext" in stored!.credentials).toBe(true);
    const decrypted = decryptJson(
      (stored!.credentials as { ciphertext: string }).ciphertext,
      TEST_KEY
    );
    expect(decrypted).toEqual({
      apiKey: "api-super-secret-ld-key",
      projectKey: "checkout-v2",
      environmentKey: "production",
    });
  });

  it("supports explicit reveal and rotate of per-environment HMAC webhook secrets", async () => {
    const { service } = createService();
    const env = await service.createEnvironment({
      name: "Staging",
      slug: "staging",
      slackChannelId: "#keel-staging",
    });

    await service.saveConnectorConfig(env.id, "sentry", { enabled: true });

    const first = await service.manageWebhookSecret(env.id, "sentry", "reveal");
    expect(first.rotated).toBe(false);
    expect(first.webhookSecret).toMatch(/^whsec_[0-9a-f]{48}$/);

    const second = await service.manageWebhookSecret(
      env.id,
      "sentry",
      "reveal"
    );
    expect(second.webhookSecret).toBe(first.webhookSecret);

    const rotated = await service.manageWebhookSecret(
      env.id,
      "sentry",
      "rotate"
    );
    expect(rotated.rotated).toBe(true);
    expect(rotated.webhookSecret).not.toBe(first.webhookSecret);

    const afterRotate = await service.manageWebhookSecret(
      env.id,
      "sentry",
      "reveal"
    );
    expect(afterRotate.webhookSecret).toBe(rotated.webhookSecret);
  });

  it("surfaces Auth Error badge on connector card only when 3+ invalid_hmac errors occur in the last 15 minutes", async () => {
    const { store, service } = createService();
    const env = await service.createEnvironment({
      name: "Prod",
      slug: "prod",
      slackChannelId: "#prod-incidents",
    });
    await service.saveConnectorConfig(env.id, "sentry", { enabled: true });

    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");

    // 1 old error (20m ago) + 2 recent errors (within 15m) -> still connected (only 2 in window)
    store.deliveries.push(
      {
        id: "d-old",
        environmentId: env.id,
        source: "sentry",
        eventType: "symptom",
        status: "invalid_hmac",
        httpStatus: 401,
        externalId: null,
        resolvedService: null,
        summary: "Invalid HMAC",
        rawPayload: {},
        normalizedEvent: null,
        createdAt: new Date(nowMs - 20 * 60_000).toISOString(),
      },
      {
        id: "d-1",
        environmentId: env.id,
        source: "sentry",
        eventType: "symptom",
        status: "invalid_hmac",
        httpStatus: 401,
        externalId: null,
        resolvedService: null,
        summary: "Invalid HMAC",
        rawPayload: {},
        normalizedEvent: null,
        createdAt: new Date(nowMs - 5 * 60_000).toISOString(),
      },
      {
        id: "d-2",
        environmentId: env.id,
        source: "sentry",
        eventType: "symptom",
        status: "invalid_hmac",
        httpStatus: 401,
        externalId: null,
        resolvedService: null,
        summary: "Invalid HMAC",
        rawPayload: {},
        normalizedEvent: null,
        createdAt: new Date(nowMs - 2 * 60_000).toISOString(),
      }
    );

    const beforeThreshold = await service.listConnectors(env.id, nowMs);
    const sentryBefore = beforeThreshold.find(
      (c) => c.connectorType === "sentry"
    );
    expect(sentryBefore?.status).toBe("connected");
    expect(sentryBefore?.recentAuthErrorCount).toBe(2);

    // 3rd error within 15m triggers auth_error
    store.deliveries.push({
      id: "d-3",
      environmentId: env.id,
      source: "sentry",
      eventType: "symptom",
      status: "invalid_hmac",
      httpStatus: 401,
      externalId: null,
      resolvedService: null,
      summary: "Invalid HMAC",
      rawPayload: {},
      normalizedEvent: null,
      createdAt: new Date(nowMs - 1 * 60_000).toISOString(),
    });

    const atThreshold = await service.listConnectors(env.id, nowMs);
    const sentryAt = atThreshold.find((c) => c.connectorType === "sentry");
    expect(sentryAt?.status).toBe("auth_error");
    expect(sentryAt?.recentAuthErrorCount).toBe(3);
  });

  it("hard-blocks saving auto_heal mode on defaultStateful actions at the server layer", async () => {
    const { service } = createService();
    const env = await service.createEnvironment({
      name: "Prod",
      slug: "prod",
      slackChannelId: "#prod-incidents",
    });

    await expect(
      service.savePolicies(env.id, [
        {
          connectorType: "k8s_agent",
          actionName: "flush_redis_db",
          mode: "auto_heal",
          minConfidenceScore: 95,
          allowedApproverGroup: null,
        },
      ])
    ).rejects.toThrow(ControlPlaneError);

    // One-click on stateful and auto_heal on reversible stateless actions succeed
    const updated = await service.savePolicies(env.id, [
      {
        connectorType: "k8s_agent",
        actionName: "flush_redis_db",
        mode: "one_click",
        minConfidenceScore: 80,
        allowedApproverGroup: "S01234567",
      },
      {
        connectorType: "launchdarkly",
        actionName: "toggle_flag_off",
        mode: "auto_heal",
        minConfidenceScore: 85,
        allowedApproverGroup: null,
      },
    ]);

    expect(
      updated.find((r) => r.actionName === "flush_redis_db")?.mode
    ).toBe("one_click");
    expect(
      updated.find((r) => r.actionName === "toggle_flag_off")
    ).toMatchObject({
      mode: "auto_heal",
      minConfidenceScore: 85,
    });
  });

  it("enforces hard environment isolation when managing ServiceAliases", async () => {
    const { service } = createService();
    const prod = await service.createEnvironment({
      name: "Prod",
      slug: "prod",
      slackChannelId: "#prod-incidents",
    });
    const staging = await service.createEnvironment({
      name: "Staging",
      slug: "staging",
      slackChannelId: "#keel-staging",
    });

    const prodAlias = await service.createServiceAlias(prod.id, {
      source: "sentry",
      externalName: "checkout-prod",
      canonicalService: "checkout",
    });

    expect(await service.listServiceAliases(staging.id)).toHaveLength(0);
    await expect(
      service.deleteServiceAlias(staging.id, prodAlias.id)
    ).rejects.toMatchObject({ httpStatus: 404 });
    expect(await service.listServiceAliases(prod.id)).toHaveLength(1);
  });
});
