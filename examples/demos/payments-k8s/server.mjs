import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const PORT = Number(process.env.PORT ?? 4104);
const APP_VERSION = process.env.APP_VERSION ?? "v1.0.0";
const POD_NAME = process.env.HOSTNAME ?? "payments-k8s-local";
const NAMESPACE = process.env.POD_NAMESPACE ?? "keel-sandbox";
const DEPLOYMENT_NAME = process.env.DEPLOYMENT_NAME ?? "payments-k8s";
const KEEL_BASE_URL = (
  process.env.KEEL_BASE_URL ?? "http://host.k3d.internal:3000"
).replace(/\/+$/, "");
const KEEL_ENV_SLUG = process.env.KEEL_ENV_SLUG ?? "staging";
const K8S_AGENT_SECRET =
  process.env.KEEL_K8S_AGENT_SECRET ?? "whsec_demo_k8s_agent";
const SENTRY_SECRET = process.env.KEEL_SENTRY_SECRET ?? "whsec_demo_sentry";

const GOOD_IMAGE = "keel-demo/payments-k8s:v1.0.0";
const BROKEN_IMAGE = "keel-demo/payments-k8s:v2.0.0-broken";
const IS_BROKEN = APP_VERSION.includes("broken");

function hmacHex(rawBody, secret) {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data, null, 2));
}

function patchDeploymentImage(targetImage) {
  return new Promise((resolve, reject) => {
    const tokenPath = "/var/run/secrets/kubernetes.io/serviceaccount/token";
    const caPath = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
    if (!fs.existsSync(tokenPath) || !fs.existsSync(caPath)) {
      return reject(new Error("Not running inside Kubernetes with ServiceAccount"));
    }
    const token = fs.readFileSync(tokenPath, "utf8").trim();
    const ca = fs.readFileSync(caPath);
    const body = JSON.stringify({
      spec: {
        template: {
          spec: {
            containers: [{ name: DEPLOYMENT_NAME, image: targetImage }],
          },
        },
      },
    });

    const req = https.request(
      {
        hostname: "kubernetes.default.svc",
        port: 443,
        path: `/apis/apps/v1/namespaces/${encodeURIComponent(NAMESPACE)}/deployments/${encodeURIComponent(DEPLOYMENT_NAME)}`,
        method: "PATCH",
        ca,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/strategic-merge-patch+json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`K8s API ${res.statusCode}: ${text.slice(0, 200)}`));
          } else {
            resolve({ status: res.statusCode, targetImage });
          }
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function postKeel(path, payload, headersFn) {
  const raw = JSON.stringify(payload);
  try {
    const res = await fetch(`${KEEL_BASE_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headersFn(raw) },
      body: raw,
      signal: AbortSignal.timeout(8_000),
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
  } catch (error) {
    return { ok: false, status: 0, error: String(error) };
  }
}

async function emitRolloutAndAlert() {
  const changeRes = await postKeel(
    `/api/webhooks/${KEEL_ENV_SLUG}/k8s_agent`,
    {
      externalId: `k8s-payments-${crypto.randomUUID()}`,
      service: "payments-k8s",
      namespace: NAMESPACE,
      deployment: DEPLOYMENT_NAME,
      containerName: DEPLOYMENT_NAME,
      kind: "deployment_rollout",
      summary: `Rolled out ${BROKEN_IMAGE} to ${NAMESPACE}/${DEPLOYMENT_NAME}`,
      currentImage: BROKEN_IMAGE,
      previousImage: GOOD_IMAGE,
      revision: 2,
      previousRevision: 1,
    },
    (raw) => ({ "x-keel-signature": `sha256=${hmacHex(raw, K8S_AGENT_SECRET)}` })
  );

  const sentryRes = await postKeel(
    `/api/webhooks/${KEEL_ENV_SLUG}/sentry`,
    {
      action: "triggered",
      data: {
        event: {
          event_id: `sentry-k8s-${crypto.randomUUID()}`,
          title: `PaymentGatewayCrash: ${BROKEN_IMAGE} returning 500s on /api/charge`,
          level: "fatal",
          datetime: new Date().toISOString(),
          project_slug: "payments-k8s",
          tags: [["service", "payments-k8s"]],
          extra: { error_rate: 0.96, pod: POD_NAME },
        },
      },
    },
    (raw) => ({
      "sentry-hook-signature": hmacHex(raw, SENTRY_SECRET),
      "sentry-hook-resource": "event_alert",
    })
  );

  return { changeRes, sentryRes };
}

function renderUi() {
  const accent = IS_BROKEN ? "#ef4444" : "#10b981";
  const badge = IS_BROKEN ? `BROKEN (${APP_VERSION})` : `Healthy (${APP_VERSION})`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Demo 4 · Payments K8s — Keel Demo</title>
  <style>
    :root { color-scheme: dark; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:#09090b; color:#f4f4f5; }
    .wrap { max-width:900px; margin:0 auto; padding:1.75rem 1.25rem; }
    .top { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem; margin-bottom:1.25rem; }
    .nav a { color:#a1a1aa; text-decoration:none; padding:0.3rem 0.65rem; border:1px solid #27272a; border-radius:6px; margin-left:0.5rem; font-size:0.85rem; }
    .badge { display:inline-flex; align-items:center; gap:0.4rem; padding:0.2rem 0.65rem; border-radius:999px; font-size:0.78rem; font-weight:600; border:1px solid #27272a; background:#18181b; }
    .dot { width:8px; height:8px; border-radius:50%; background:${accent}; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:1rem; }
    .card { background:#111113; border:1px solid #27272a; border-radius:10px; padding:1.15rem; }
    .kv { display:flex; justify-content:space-between; padding:0.35rem 0; border-bottom:1px solid #1f1f23; font-size:0.85rem; }
    .v { font-family:ui-monospace,monospace; }
    .ok { color:#34d399; } .err { color:#f87171; }
    .btns { display:flex; flex-wrap:wrap; gap:0.55rem; margin-top:0.85rem; }
    button { background:#27272a; color:#f4f4f5; border:1px solid #3f3f46; border-radius:7px; padding:0.5rem 0.85rem; font-size:0.83rem; font-weight:600; cursor:pointer; }
    button.danger { background:#450a0a; border-color:#991b1b; color:#fecaca; }
    button.primary { background:#064e3b; border-color:#047857; color:#d1fae5; }
    pre { background:#09090b; border:1px solid #27272a; border-radius:8px; padding:0.85rem; font-size:0.78rem; overflow:auto; max-height:260px; margin-top:0.75rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div>
        <div style="display:flex;align-items:center;gap:0.65rem;flex-wrap:wrap">
          <h1 style="margin:0;font-size:1.4rem">Demo 4 · Payments K8s (Live k3d Pod)</h1>
          <span class="badge"><span class="dot" id="dot"></span><span id="btxt">${badge}</span></span>
        </div>
        <div style="color:#a1a1aa;font-size:0.88rem;margin-top:0.25rem">
          Real Kubernetes Deployment inside k3d (keel-sandbox). Deploying v2.0.0-broken replaces this pod — Keel runs real k8s_agent rollout_undo back to v1.0.0!
        </div>
      </div>
      <div class="nav">
        <a href="http://localhost:4100">Demo Hub</a>
        <a href="http://localhost:3000" target="_blank">Keel ↗</a>
      </div>
    </div>
    <div class="grid">
      <div class="card">
        <h2 style="margin:0 0 0.6rem;font-size:0.95rem">Live Pod Identity</h2>
        <div class="kv"><span>Running Image Tag</span><span class="v ${IS_BROKEN ? "err" : "ok"}" id="ver">${APP_VERSION}</span></div>
        <div class="kv"><span>Kubernetes Pod Name</span><span class="v" id="pod">${POD_NAME}</span></div>
        <div class="kv"><span>Namespace / Deployment</span><span class="v">${NAMESPACE}/${DEPLOYMENT_NAME}</span></div>
        <div class="btns">
          <button class="primary" onclick="testCharge()">POST /api/charge</button>
          <button onclick="callApi('/chaos/reset')">Reset to v1.0.0</button>
        </div>
      </div>
      <div class="card">
        <h2 style="margin:0 0 0.6rem;font-size:0.95rem">Chaos Trigger (Real K8s Rollout)</h2>
        <p style="font-size:0.84rem;color:#a1a1aa;margin:0">
          Patches the live Deployment in k3d to <code>keel-demo/payments-k8s:v2.0.0-broken</code> and emits signed <code>k8s_agent</code> + Sentry P0 webhooks to Keel.
        </p>
        <div class="btns">
          <button class="danger" onclick="callApi('/chaos/deploy-broken')">
            Roll Out Broken Image (v2.0.0-broken)
          </button>
        </div>
        <pre id="out">Click to trigger a real K8s rollout…</pre>
      </div>
    </div>
  </div>
  <script>
    async function refresh() {
      try {
        const res = await fetch('/health');
        const d = await res.json();
        document.getElementById('dot').style.background = d.healthy ? '#10b981' : '#ef4444';
        document.getElementById('btxt').textContent = d.healthy ? 'Healthy (' + d.version + ')' : 'BROKEN (' + d.version + ')';
        const v = document.getElementById('ver');
        v.textContent = d.version;
        v.className = 'v ' + (d.healthy ? 'ok' : 'err');
        document.getElementById('pod').textContent = d.pod;
      } catch {
        document.getElementById('btxt').textContent = 'Pod Rolling Over…';
        document.getElementById('dot').style.background = '#f59e0b';
      }
    }
    async function callApi(path) {
      document.getElementById('out').textContent = 'Calling ' + path + '...';
      try {
        const res = await fetch(path, { method:'POST' });
        document.getElementById('out').textContent = JSON.stringify(await res.json(), null, 2);
      } catch (e) {
        document.getElementById('out').textContent = 'Pod rotating — refresh in 2s...';
      }
      setTimeout(refresh, 2000);
    }
    async function testCharge() {
      const res = await fetch('/api/charge', { method:'POST' });
      document.getElementById('out').textContent = 'HTTP ' + res.status + '\\n' + JSON.stringify(await res.json(), null, 2);
    }
    setInterval(refresh, 2500);
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(renderUi());
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      healthy: !IS_BROKEN,
      service: "payments-k8s",
      version: APP_VERSION,
      image: IS_BROKEN ? BROKEN_IMAGE : GOOD_IMAGE,
      pod: POD_NAME,
      namespace: NAMESPACE,
    });
  }

  if (req.method === "POST" && url.pathname === "/api/charge") {
    if (IS_BROKEN) {
      return sendJson(res, 500, {
        error: `PaymentGatewayCrash in ${BROKEN_IMAGE}`,
        pod: POD_NAME,
        version: APP_VERSION,
      });
    }
    return sendJson(res, 200, {
      charged: true,
      chargeId: `ch_${crypto.randomBytes(4).toString("hex")}`,
      version: APP_VERSION,
      pod: POD_NAME,
    });
  }

  if (req.method === "POST" && url.pathname === "/chaos/deploy-broken") {
    try {
      const patchRes = await patchDeploymentImage(BROKEN_IMAGE);
      const keelRes = await emitRolloutAndAlert();
      return sendJson(res, 200, {
        scenario: "k8s_real_rollout_undo",
        patchedTo: BROKEN_IMAGE,
        patchRes,
        keelRes,
      });
    } catch (error) {
      return sendJson(res, 500, { error: String(error) });
    }
  }

  if (req.method === "POST" && url.pathname === "/chaos/reset") {
    try {
      const patchRes = await patchDeploymentImage(GOOD_IMAGE);
      return sendJson(res, 200, { reset: true, patchedTo: GOOD_IMAGE, patchRes });
    } catch (error) {
      return sendJson(res, 500, { error: String(error) });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[payments-k8s] ${APP_VERSION} listening on :${PORT} (pod=${POD_NAME})`);
});
