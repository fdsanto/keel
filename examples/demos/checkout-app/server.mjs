import crypto from "node:crypto";
import http from "node:http";
import {
  emitAwsEventBridge,
  emitCustomChange,
  emitLaunchDarklyChange,
  emitSentryAlert,
  readBody,
  renderPageShell,
  sendHtml,
  sendJson,
} from "../shared/keel-client.mjs";

const PORT = Number(process.env.PORT ?? 4101);
const SELF_PUBLIC_URL = (
  process.env.SELF_PUBLIC_URL ?? `http://localhost:${PORT}`
).replace(/\/+$/, "");

const state = {
  service: "checkout-app",
  ecsVersion: "checkout-app:1",
  flags: {
    "checkout-express-v2": false,
  },
  tenantSettings: {
    "tenant-acme": { taxEngine: "v1" },
    "tenant-globex": { taxEngine: "v1" },
  },
  events: [],
};

function logEvent(message, meta = null) {
  state.events.unshift({
    at: new Date().toISOString(),
    message,
    ...(meta ? { meta } : {}),
  });
  if (state.events.length > 25) state.events.length = 25;
}

function isHealthy() {
  return (
    !state.flags["checkout-express-v2"] &&
    state.tenantSettings["tenant-acme"].taxEngine === "v1"
  );
}

function renderUi() {
  return renderPageShell({
    title: "Demo 1 · Checkout App",
    subtitle:
      "Tests LaunchDarkly flag rollback (real PATCH /api/v2/flags), tenant setting rollback, and Keel's blast-radius tie-breaker vs. competing deploys.",
    badge: isHealthy() ? "Healthy" : "Broken",
    accent: isHealthy() ? "#10b981" : "#ef4444",
    body: `
      <div class="grid">
        <div class="card">
          <h2>Live Runtime State</h2>
          <div class="kv"><span class="k">Flag: checkout-express-v2</span><span class="v" id="flag-val">—</span></div>
          <div class="kv"><span class="k">tenant-acme taxEngine</span><span class="v" id="acme-val">—</span></div>
          <div class="kv"><span class="k">tenant-globex taxEngine</span><span class="v" id="globex-val">—</span></div>
          <div class="kv"><span class="k">Running ECS revision</span><span class="v" id="ecs-val">—</span></div>
          <div class="btns">
            <button class="primary" onclick="testCheckout('tenant-acme')">Test Checkout (acme)</button>
            <button onclick="testCheckout('tenant-globex')">Test Checkout (globex)</button>
            <button onclick="callApi('/chaos/reset')">Reset Healthy</button>
          </div>
        </div>
        <div class="card">
          <h2>Chaos Triggers</h2>
          <p style="font-size:0.84rem;color:#a1a1aa;margin:0 0 0.65rem">
            Each trigger breaks live checkout and sends signed change + Sentry alert webhooks to Keel Staging.
          </p>
          <div class="btns">
            <button class="danger" onclick="callApi('/chaos/flag-vs-deploy')">
              1. Break Flag + Competing Deploy (Tie-Breaker)
            </button>
            <button class="amber" onclick="callApi('/chaos/tenant-setting')">
              2. Break tenant-acme Setting Only
            </button>
          </div>
          <pre id="out">Click a button to test…</pre>
        </div>
      </div>
      <div class="card" style="margin-top:1rem">
        <h2>Recent Activity & Rollback Callbacks</h2>
        <pre id="events">Loading…</pre>
      </div>
    `,
    script: `
      async function refresh() {
        const res = await fetch('/health');
        const d = await res.json();
        const healthy = d.healthy;
        document.getElementById('status-dot').style.background = healthy ? '#10b981' : '#ef4444';
        document.getElementById('status-badge').textContent = healthy ? 'Healthy' : 'Broken (500s)';
        const fv = document.getElementById('flag-val');
        fv.textContent = d.flags['checkout-express-v2'] ? 'ON (BROKEN)' : 'OFF (safe)';
        fv.className = 'v ' + (d.flags['checkout-express-v2'] ? 'err' : 'ok');
        const av = document.getElementById('acme-val');
        av.textContent = d.tenantSettings['tenant-acme'].taxEngine;
        av.className = 'v ' + (d.tenantSettings['tenant-acme'].taxEngine === 'v1' ? 'ok' : 'err');
        const gv = document.getElementById('globex-val');
        gv.textContent = d.tenantSettings['tenant-globex'].taxEngine;
        gv.className = 'v ok';
        document.getElementById('ecs-val').textContent = d.ecsVersion;
        document.getElementById('events').textContent = JSON.stringify(d.events, null, 2);
      }
      async function callApi(path) {
        document.getElementById('out').textContent = 'Calling ' + path + '...';
        const res = await fetch(path, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
        document.getElementById('out').textContent = JSON.stringify(await res.json(), null, 2);
        await refresh();
      }
      async function testCheckout(tenantId) {
        const res = await fetch('/api/checkout', {
          method: 'POST',
          headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ tenantId, emitAlert: false })
        });
        document.getElementById('out').textContent = 'HTTP ' + res.status + '\\n' + JSON.stringify(await res.json(), null, 2);
      }
      refresh();
      setInterval(refresh, 2000);
    `,
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 200, { ok: true });
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (req.method === "GET" && url.pathname === "/") {
    return sendHtml(res, renderUi());
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, healthy: isHealthy(), ...state });
  }

  // Real checkout API endpoint
  if (req.method === "POST" && url.pathname === "/api/checkout") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const tenantId = String(body.tenantId ?? "tenant-acme");
    const emitAlert = body.emitAlert !== false;
    const taxEngine = state.tenantSettings[tenantId]?.taxEngine ?? "v1";

    if (state.flags["checkout-express-v2"]) {
      const msg = "checkout-express-v2 flag caused Stripe 504 gateway timeout";
      const alert = emitAlert
        ? await emitSentryAlert({ service: state.service, title: msg, errorRate: 0.72 })
        : null;
      return sendJson(res, 500, { error: msg, tenantId, keelAlert: alert });
    }
    if (taxEngine === "broken-v2") {
      const msg = `TaxEngineNullPointer: broken-v2 failed for ${tenantId}`;
      const alert = emitAlert
        ? await emitSentryAlert({
            service: state.service,
            title: msg,
            tenantId,
            errorRate: 0.91,
          })
        : null;
      return sendJson(res, 500, { error: msg, tenantId, keelAlert: alert });
    }
    return sendJson(res, 200, {
      orderId: `ord_${crypto.randomBytes(4).toString("hex")}`,
      tenantId,
      taxEngine,
      flag: state.flags["checkout-express-v2"],
    });
  }

  // Chaos 1: Competing ECS deploy + LaunchDarkly flag flip -> tests Blast-Radius Tie-Breaker!
  if (req.method === "POST" && url.pathname === "/chaos/flag-vs-deploy") {
    state.ecsVersion = "checkout-app:2";
    state.flags["checkout-express-v2"] = true;

    const deployRes = await emitAwsEventBridge({
      id: `eb-checkout-deploy-${crypto.randomUUID()}`,
      time: new Date().toISOString(),
      source: "aws.ecs",
      region: "us-east-1",
      detail: {
        eventSource: "ecs.amazonaws.com",
        eventName: "UpdateService",
        service: state.service,
        requestParameters: {
          cluster: "staging-cluster",
          service: state.service,
          taskDefinition: "checkout-app:2",
        },
        previousState: { taskDefinition: "checkout-app:1" },
      },
    });

    const flagRes = await emitLaunchDarklyChange({
      flagKey: "checkout-express-v2",
      service: state.service,
      enabled: true,
    });

    const symptomRes = await emitSentryAlert({
      service: state.service,
      title: "P0 Checkout Stripe 504 spike after flag + deploy",
      errorRate: 0.74,
    });

    logEvent("Chaos triggered: LaunchDarkly flag ON + competing ECS deploy + Sentry P0");
    return sendJson(res, 200, {
      scenario: "flag_vs_deploy_tiebreaker",
      expectedWinner: "launchdarkly:toggle_flag_off",
      deployRes,
      flagRes,
      symptomRes,
    });
  }

  // Chaos 2: Tenant-scoped setting bug (only breaks tenant-acme!)
  if (req.method === "POST" && url.pathname === "/chaos/tenant-setting") {
    state.tenantSettings["tenant-acme"] = { taxEngine: "broken-v2" };

    const changeRes = await emitCustomChange({
      externalId: `tenant-tax-${crypto.randomUUID()}`,
      service: state.service,
      tenantId: "tenant-acme",
      changeType: "tenant_setting",
      summary: "Updated tenant-acme taxEngine: v1 -> broken-v2",
      diff: { field: "taxEngine", before: "v1", after: "broken-v2" },
      reversible: true,
      stateful: false,
      rollbackAction: "revert_tenant_setting",
      rollbackPayload: {
        rollbackWebhookUrl: `${SELF_PUBLIC_URL}/api/internal/rollback`,
        body: { kind: "tenant_setting", tenantId: "tenant-acme", taxEngine: "v1" },
      },
    });

    const symptomRes = await emitSentryAlert({
      service: state.service,
      tenantId: "tenant-acme",
      title: "TaxEngineNullPointer on tenant-acme checkout",
      errorRate: 0.91,
    });

    logEvent("Chaos triggered: tenant-acme taxEngine=broken-v2 + tenant-scoped Sentry P0");
    return sendJson(res, 200, {
      scenario: "tenant_setting_culprit",
      expectedWinner: "custom_webhook:revert_tenant_setting",
      changeRes,
      symptomRes,
    });
  }

  // REAL LaunchDarkly Semantic Patch API endpoint (invoked by Keel LaunchDarklyRollbackExecutor!)
  const ldPatchMatch = url.pathname.match(/^\/api\/v2\/flags\/([^/]+)\/([^/]+)$/);
  if (req.method === "PATCH" && ldPatchMatch) {
    const flagKey = decodeURIComponent(ldPatchMatch[2]);
    const body = JSON.parse((await readBody(req)) || "{}");
    const instructions = Array.isArray(body.instructions) ? body.instructions : [];
    const turnOff = instructions.some((i) => i?.kind === "turnFlagOff");
    if (turnOff) {
      state.flags[flagKey] = false;
    }
    logEvent(`KEEL ROLLBACK (LaunchDarkly PATCH): flag "${flagKey}" -> OFF`, body);
    return sendJson(res, 200, {
      key: flagKey,
      on: state.flags[flagKey],
      comment: body.comment ?? "",
    });
  }

  // REAL Custom Webhook Rollback endpoint (invoked by Keel CustomWebhookRollbackExecutor!)
  if (req.method === "POST" && url.pathname === "/api/internal/rollback") {
    const body = JSON.parse((await readBody(req)) || "{}");
    if (body.kind === "tenant_setting" && body.tenantId) {
      state.tenantSettings[body.tenantId] = {
        taxEngine: String(body.taxEngine ?? "v1"),
      };
    }
    logEvent("KEEL ROLLBACK (Custom Webhook): reverted tenant setting", body);
    return sendJson(res, 200, { reverted: true, state });
  }

  if (req.method === "POST" && url.pathname === "/chaos/reset") {
    state.ecsVersion = "checkout-app:1";
    state.flags["checkout-express-v2"] = false;
    state.tenantSettings["tenant-acme"] = { taxEngine: "v1" };
    logEvent("Reset to healthy state");
    return sendJson(res, 200, { reset: true, healthy: isHealthy() });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[checkout-app] Demo 1 listening on :${PORT}`);
});
