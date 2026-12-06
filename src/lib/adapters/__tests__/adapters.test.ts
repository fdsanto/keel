import { describe, expect, it, vi } from "vitest";
import {
  CustomWebhookChangeAdapter,
  CustomWebhookRollbackExecutor,
  validateSafeRollbackUrl,
} from "@/lib/adapters/custom-webhook";
import { WebhookPayloadError } from "@/lib/adapters/errors";
import {
  LaunchDarklyChangeAdapter,
  LaunchDarklyRollbackExecutor,
} from "@/lib/adapters/launchdarkly";
import { SentrySymptomAdapter } from "@/lib/adapters/sentry";
import { computeHmacSha256Hex, verifyHmacSha256 } from "@/lib/crypto";

describe("SentrySymptomAdapter", () => {
  const adapter = new SentrySymptomAdapter();

  it("verifies sentry-hook-signature HMAC-SHA256 over raw body", () => {
    const rawBody = JSON.stringify({ action: "triggered", data: {} });
    const secret = "sentry_env_secret";
    const sig = computeHmacSha256Hex(rawBody, secret);

    const goodHeaders = new Headers({ "sentry-hook-signature": sig });
    const badHeaders = new Headers({ "sentry-hook-signature": "0".repeat(64) });

    expect(adapter.verifySignature(rawBody, goodHeaders, secret)).toBe(true);
    expect(adapter.verifySignature(rawBody, badHeaders, secret)).toBe(false);
    expect(adapter.verifySignature(`${rawBody} `, goodHeaders, secret)).toBe(
      false
    );
  });

  it("parses event_alert payload into normalized SymptomEvent", async () => {
    const rawBody = JSON.stringify({
      action: "triggered",
      data: {
        triggered_rule: "Checkout 500 Spike",
        event: {
          event_id: "evt_sentry_999",
          title: "PaymentGatewayTimeoutError: Stripe 504",
          level: "fatal",
          datetime: "2026-12-06T12:00:00.000Z",
          project_slug: "checkout-prod",
          web_url: "https://sentry.io/issues/999/",
          tags: [
            ["service", "checkout-prod"],
            ["tenant_id", "tenant-acme"],
          ],
          extra: { error_rate: 0.37 },
        },
      },
    });

    const headers = new Headers({ "sentry-hook-resource": "event_alert" });
    const event = await adapter.parseWebhook(rawBody, headers);

    expect(event).toMatchObject({
      externalId: "evt_sentry_999",
      source: "sentry",
      timestamp: "2026-12-06T12:00:00.000Z",
      severity: "p0",
      service: "checkout-prod",
      tenantId: "tenant-acme",
      title: "PaymentGatewayTimeoutError: Stripe 504",
      errorRate: 0.37,
      rawUrl: "https://sentry.io/issues/999/",
    });
  });

  it("parses metric_alert payload and rejects malformed payloads", async () => {
    const metricBody = JSON.stringify({
      action: "critical",
      data: {
        metric_alert: {
          id: 42,
          title: "High error rate on billing",
          date_started: "2026-12-06T12:05:00.000Z",
          projects: ["billing-api"],
          error_rate: 0.55,
        },
      },
    });

    const event = await adapter.parseWebhook(metricBody, new Headers());
    expect(event.severity).toBe("p0");
    expect(event.service).toBe("billing-api");
    expect(event.externalId).toBe("metric:42:2026-12-06T12:05:00.000Z");

    await expect(
      adapter.parseWebhook("{not-json", new Headers())
    ).rejects.toBeInstanceOf(WebhookPayloadError);
  });
});

describe("LaunchDarklyChangeAdapter & LaunchDarklyRollbackExecutor", () => {
  const adapter = new LaunchDarklyChangeAdapter();

  it("verifies x-ld-signature and parses flag update into reversible ChangeEvent", async () => {
    const rawBody = JSON.stringify({
      _id: "ld_audit_123",
      date: Date.parse("2026-12-06T11:57:00.000Z"),
      kind: "flag",
      title: "Turned on new-checkout-v2 in production",
      member: { email: "eng@acme.com" },
      accesses: [
        {
          action: "updateOn",
          resource: "proj/commerce:env/production:flag/new-checkout-v2",
        },
      ],
      target: {
        tags: ["service:checkout"],
        tenantId: "tenant-acme",
      },
    });

    const secret = "ld_prod_secret";
    const headers = new Headers({
      "x-ld-signature": computeHmacSha256Hex(rawBody, secret),
    });

    expect(adapter.verifySignature(rawBody, headers, secret)).toBe(true);

    const change = await adapter.parseWebhook(rawBody, headers);
    expect(change).toMatchObject({
      externalId: "ld_audit_123",
      source: "launchdarkly",
      timestamp: "2026-12-06T11:57:00.000Z",
      service: "checkout",
      tenantId: "tenant-acme",
      changeType: "feature_flag",
      reversible: true,
      stateful: false,
      rollbackAction: "toggle_flag_off",
      rollbackPayload: {
        projectKey: "commerce",
        environmentKey: "production",
        flagKey: "new-checkout-v2",
        targetState: false,
      },
    });
  });

  it("marks destructive deleteFlag audit events as non-reversible", async () => {
    const rawBody = JSON.stringify({
      _id: "ld_del_1",
      date: Date.parse("2026-12-06T11:50:00.000Z"),
      accesses: [
        {
          action: "deleteFlag",
          resource: "proj/commerce:env/production:flag/old-flag",
        },
      ],
    });

    const change = await adapter.parseWebhook(rawBody, new Headers());
    expect(change.reversible).toBe(false);
    expect(change.rollbackAction).toBeNull();
    expect(change.rollbackPayload).toBeNull();
  });

  it("executes toggle_flag_off semantic PATCH against LaunchDarkly API", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ key: "new-checkout-v2" }), { status: 200 })
    );
    const executor = new LaunchDarklyRollbackExecutor({
      fetchImpl: mockFetch,
    });

    const result = await executor.execute(
      "toggle_flag_off",
      {
        projectKey: "commerce",
        environmentKey: "production",
        flagKey: "new-checkout-v2",
      },
      { apiKey: "api-ld-prod-token" }
    );

    expect(result.success).toBe(true);
    expect(result.externalUrl).toContain("new-checkout-v2");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe(
      "https://app.launchdarkly.com/api/v2/flags/commerce/new-checkout-v2"
    );
    expect(init?.method).toBe("PATCH");
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe(
      "api-ld-prod-token"
    );
    expect((init?.headers as Record<string, string>)["Content-Type"]).toContain(
      "launchdarkly.semanticpatch"
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      environmentKey: "production",
      instructions: [{ kind: "turnFlagOff" }],
    });
  });
});

describe("CustomWebhookChangeAdapter & CustomWebhookRollbackExecutor", () => {
  const adapter = new CustomWebhookChangeAdapter();

  it("strictly requires sha256= prefixed X-Keel-Signature header", () => {
    const rawBody = JSON.stringify({
      externalId: "cust-1",
      service: "checkout",
      summary: "Updated tax provider",
    });
    const secret = "whsec_custom_prod";
    const rawHex = computeHmacSha256Hex(rawBody, secret);

    expect(
      adapter.verifySignature(
        rawBody,
        new Headers({ "x-keel-signature": `sha256=${rawHex}` }),
        secret
      )
    ).toBe(true);
    expect(
      adapter.verifySignature(
        rawBody,
        new Headers({ "x-keel-signature": rawHex }),
        secret
      )
    ).toBe(false);
  });

  it("enforces safe outbound rollback URL rules", () => {
    expect(
      validateSafeRollbackUrl("https://api.myapp.com/internal/rollback").origin
    ).toBe("https://api.myapp.com");
    expect(
      validateSafeRollbackUrl("http://localhost:4000/rollback").origin
    ).toBe("http://localhost:4000");
    expect(
      validateSafeRollbackUrl("http://127.0.0.1:4000/rollback").origin
    ).toBe("http://127.0.0.1:4000");

    expect(() =>
      validateSafeRollbackUrl("http://api.myapp.com/rollback")
    ).toThrow(/only https/);
    expect(() =>
      validateSafeRollbackUrl("https://169.254.169.254/latest/meta-data")
    ).toThrow(/metadata/);
    expect(() =>
      validateSafeRollbackUrl("http://169.254.169.254/latest/meta-data")
    ).toThrow(/metadata/);
    expect(() => validateSafeRollbackUrl("file:///etc/passwd")).toThrow();
  });

  it("executes revert_tenant_setting with outbound X-Keel-Signature", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ reverted: true }), { status: 200 })
    );
    const executor = new CustomWebhookRollbackExecutor({
      fetchImpl: mockFetch,
    });

    const outboundSecret = "whsec_outbound_123";
    const result = await executor.execute(
      "revert_tenant_setting",
      {
        rollbackWebhookUrl: "https://api.myapp.com/tenants/acme/rollback",
        body: { setting: "tax_engine", value: "v1" },
      },
      { outboundSigningSecret: outboundSecret }
    );

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe("https://api.myapp.com/tenants/acme/rollback");
    expect(init?.method).toBe("POST");

    const headers = init?.headers as Record<string, string>;
    const sentBody = String(init?.body);
    expect(JSON.parse(sentBody)).toEqual({
      setting: "tax_engine",
      value: "v1",
    });
    expect(
      verifyHmacSha256(sentBody, headers["X-Keel-Signature"], outboundSecret, {
        requirePrefix: true,
      })
    ).toBe(true);
  });
});
