import crypto from "node:crypto";
import http from "node:http";

const PORT = Number(process.env.PORT ?? 4000);
const KEEL_BASE_URL = (process.env.KEEL_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const KEEL_ENV_SLUG = process.env.KEEL_ENV_SLUG ?? "staging";
const CUSTOM_SECRET = process.env.KEEL_CUSTOM_WEBHOOK_SECRET ?? "whsec_sandbox_custom";
const SENTRY_SECRET = process.env.KEEL_SENTRY_WEBHOOK_SECRET ?? "whsec_sandbox_sentry";
const ROLLBACK_BASE_URL = (process.env.SANDBOX_ROLLBACK_BASE_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, "");

// Mutable runtime state for sandbox fault injection & instant rollback verification
const state = {
  flags: {
    "checkout-express-v2": false,
  },
  tenantSettings: {
    "tenant-acme": { taxEngine: "v1" },
  },
  cacheBug: {
    badTtlEnabled: false,
    hotKeyAmplification: false,
  },
  errorCount: 0,
  lastRollback: null,
};

function signHex(rawBody, secret) {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

async function emitSignedKeelChange(event) {
  const rawBody = JSON.stringify(event);
  const sig = `sha256=${signHex(rawBody, CUSTOM_SECRET)}`;
  try {
    const res = await fetch(`${KEEL_BASE_URL}/api/v1/${KEEL_ENV_SLUG}/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Keel-Signature": sig,
      },
      body: rawBody,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    return { status: 0, error: String(err) };
  }
}

async function emitSentryAlert({ title, tenantId = null, errorRate = 0.5 }) {
  const payload = {
    action: "triggered",
    data: {
      event: {
        event_id: `sandbox-${crypto.randomUUID()}`,
        title,
        level: "fatal",
        datetime: new Date().toISOString(),
        project_slug: "checkout",
        tags: [
          ["service", "checkout"],
          ...(tenantId ? [["tenant_id", tenantId]] : []),
        ],
        extra: { error_rate: errorRate },
      },
    },
  };
  const rawBody = JSON.stringify(payload);
  const sig = signHex(rawBody, SENTRY_SECRET);
  try {
    const res = await fetch(`${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/sentry`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "sentry-hook-signature": sig,
        "sentry-hook-resource": "event_alert",
      },
      body: rawBody,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    return { status: 0, error: String(err) };
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function renderCheckoutPage() {
  const broken =
    state.flags["checkout-express-v2"] || state.cacheBug.badTtlEnabled;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Keel Sandbox — Checkout</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; background: #09090b; color: #f4f4f5; padding: 2rem; }
    .card { max-width: 520px; margin: 0 auto; background: #18181b; border: 1px solid #27272a; border-radius: 10px; padding: 1.5rem; }
    button { background: #f4f4f5; color: #09090b; border: 0; border-radius: 6px; padding: 0.6rem 1rem; font-weight: 600; cursor: pointer; }
    .err { color: #f87171; margin-top: 1rem; font-family: ui-monospace, monospace; font-size: 0.875rem; }
    .ok { color: #34d399; margin-top: 1rem; font-family: ui-monospace, monospace; font-size: 0.875rem; }
  </style>
</head>
<body>
  <main class="card" data-testid="checkout-page" data-healthy="${String(!broken)}">
    <h1>Sandbox Checkout</h1>
    <p>Order total: <strong>$49.00</strong></p>
    <button id="pay-btn" type="button" onclick="submitOrder()">Complete Purchase</button>
    <div id="status" class="${broken ? "err" : "ok"}">
      ${broken ? "ERROR: Payment gateway regression active (flag/cache bug)" : "Ready"}
    </div>
  </main>
  <script>
    async function submitOrder() {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: 'tenant-acme', amountCents: 4900 })
      });
      const data = await res.json();
      const el = document.getElementById('status');
      el.className = res.ok ? 'ok' : 'err';
      el.textContent = res.ok ? 'Order confirmed: ' + data.orderId : 'Checkout failed: ' + data.error;
    }
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, state });
  }

  // UI route for Bombadil UI invariant verification
  if (req.method === "GET" && url.pathname === "/checkout") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(renderCheckoutPage());
  }

  // Checkout API (fails with 500 + emits Sentry P0 when bad flag, bad tenant setting, or cache bug is active)
  if (req.method === "POST" && url.pathname === "/api/checkout") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const tenantId = body.tenantId ?? "tenant-acme";
    const tenantTax = state.tenantSettings[tenantId]?.taxEngine ?? "v1";

    if (
      state.flags["checkout-express-v2"] ||
      tenantTax === "broken-v2" ||
      state.cacheBug.badTtlEnabled
    ) {
      state.errorCount += 1;
      const reason = state.flags["checkout-express-v2"]
        ? "Flag checkout-express-v2 caused Stripe 504"
        : tenantTax === "broken-v2"
          ? `Tenant setting taxEngine=broken-v2 threw NPE for ${tenantId}`
          : "Redis bad-TTL hot-key storm caused 503";

      const keel = await emitSentryAlert({
        title: reason,
        tenantId: tenantTax === "broken-v2" ? tenantId : null,
        errorRate: 0.65,
      });
      return sendJson(res, 500, { error: reason, keelAlert: keel });
    }

    return sendJson(res, 200, {
      orderId: `ord_${crypto.randomBytes(4).toString("hex")}`,
      tenantId,
      taxEngine: tenantTax,
    });
  }

  // Admin: toggle feature flag and emit signed ChangeEvent to Keel
  if (req.method === "POST" && url.pathname === "/api/admin/flag") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const flagKey = body.flagKey ?? "checkout-express-v2";
    const previous = Boolean(state.flags[flagKey]);
    const next = Boolean(body.enabled);
    state.flags[flagKey] = next;

    const keel = await emitSignedKeelChange({
      externalId: `sandbox-flag-${crypto.randomUUID()}`,
      service: "checkout",
      tenantId: null,
      changeType: "feature_flag",
      summary: `Sandbox flag ${flagKey} changed ${previous} -> ${next}`,
      diff: { flagKey, before: previous, after: next },
      reversible: true,
      stateful: false,
      rollbackAction: "revert_tenant_setting",
      rollbackPayload: {
        rollbackWebhookUrl: `${ROLLBACK_BASE_URL}/api/internal/rollback`,
        body: { kind: "flag", flagKey, enabled: previous },
      },
    });
    return sendJson(res, 200, { flagKey, enabled: next, keel });
  }

  // Admin: update tenant setting and emit signed ChangeEvent to Keel
  if (req.method === "POST" && url.pathname === "/api/admin/tenant-setting") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const tenantId = body.tenantId ?? "tenant-acme";
    const previous = state.tenantSettings[tenantId]?.taxEngine ?? "v1";
    const next = body.taxEngine ?? "broken-v2";
    state.tenantSettings[tenantId] = { taxEngine: next };

    const keel = await emitSignedKeelChange({
      externalId: `sandbox-tenant-${crypto.randomUUID()}`,
      service: "checkout",
      tenantId,
      changeType: "tenant_setting",
      summary: `Updated taxEngine for ${tenantId}: ${previous} -> ${next}`,
      diff: { before: previous, after: next },
      reversible: true,
      stateful: false,
      rollbackAction: "revert_tenant_setting",
      rollbackPayload: {
        rollbackWebhookUrl: `${ROLLBACK_BASE_URL}/api/internal/rollback`,
        body: { kind: "tenant_setting", tenantId, taxEngine: previous },
      },
    });
    return sendJson(res, 200, { tenantId, taxEngine: next, keel });
  }

  // Admin: toggle --profile cache bad-TTL / hot-key bug
  if (req.method === "POST" && url.pathname === "/api/admin/cache-bug") {
    const body = JSON.parse((await readBody(req)) || "{}");
    state.cacheBug.badTtlEnabled = Boolean(body.badTtlEnabled);
    state.cacheBug.hotKeyAmplification = Boolean(body.hotKeyAmplification);
    return sendJson(res, 200, { cacheBug: state.cacheBug });
  }

  // Rollback receiver invoked by Keel CustomWebhookRollbackExecutor
  if (req.method === "POST" && url.pathname === "/api/internal/rollback") {
    const raw = await readBody(req);
    const body = JSON.parse(raw || "{}");
    if (body.kind === "flag" && body.flagKey) {
      state.flags[body.flagKey] = Boolean(body.enabled);
    } else if (body.kind === "tenant_setting" && body.tenantId) {
      state.tenantSettings[body.tenantId] = {
        taxEngine: body.taxEngine ?? "v1",
      };
    }
    state.cacheBug.badTtlEnabled = false;
    state.lastRollback = { at: new Date().toISOString(), body };
    return sendJson(res, 200, { reverted: true, state });
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[keel-sandbox] Checkout API listening on http://localhost:${PORT}`);
});
