import http from "node:http";
import { renderPageShell, sendHtml, sendJson } from "../shared/keel-client.mjs";

const PORT = Number(process.env.PORT ?? 4100);

const APPS = [
  {
    id: "checkout-app",
    name: "Demo 1 · Checkout App",
    publicUrl: "http://localhost:4101",
    internalUrl: process.env.CHECKOUT_URL ?? "http://checkout-app:4101",
    tests: "LaunchDarkly PATCH flag rollback, tenant setting revert, blast-radius tie-breaker",
  },
  {
    id: "invoice-worker",
    name: "Demo 2 · Invoice Worker",
    publicUrl: "http://localhost:4102",
    internalUrl: process.env.INVOICE_URL ?? "http://invoice-worker:4102",
    tests: "Real ElasticMQ SQS + DLQ, Redpanda Kafka, ECS rollback + BullMQ post-health-check DLQ redrive",
  },
  {
    id: "catalog-cache-api",
    name: "Demo 3 · Catalog Cache API",
    publicUrl: "http://localhost:4103",
    internalUrl: process.env.CATALOG_URL ?? "http://catalog-cache-api:4103",
    tests: "Real Redis hot-key storm, live session protection, FLUSHDB stateful hard-block",
  },
  {
    id: "payments-k8s",
    name: "Demo 4 · Payments K8s (k3d)",
    publicUrl: "http://localhost:4104",
    internalUrl: process.env.PAYMENTS_URL ?? "http://host.docker.internal:4104",
    tests: "Real Kubernetes Deployment v2-broken -> v1.0.0 rollback via k8s_agent rollout_undo",
  },
  {
    id: "orders-aws-sim",
    name: "Demo 5 · Orders AWS Sim",
    publicUrl: "http://localhost:4105",
    internalUrl: process.env.ORDERS_URL ?? "http://orders-aws-sim:4105",
    tests: "Real SigV4 ECS UpdateService, Lambda UpdateAlias, and RDS stateful hard-block",
  },
];

async function probe(app) {
  try {
    const res = await fetch(`${app.internalUrl}/health`, {
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return { ...app, reachable: false, healthy: false };
    const data = await res.json();
    return {
      ...app,
      reachable: true,
      healthy: Boolean(data.healthy ?? data.ok),
      summary: {
        version:
          data.version ??
          data.activeTaskDefinition ??
          data.ecsTaskDef ??
          (data.cacheTtlMs ? `TTL ${data.cacheTtlMs}ms` : undefined),
        dlqDepth: data.sqsDlqDepth,
        activeSessions: data.redis?.activeSessions,
      },
    };
  } catch {
    return { ...app, reachable: false, healthy: false };
  }
}

function renderHub() {
  return renderPageShell({
    title: "Keel · 5-App Local Demo Hub",
    subtitle:
      "Every Keel failure mode and rollback mechanism isolated in its own live local service (Redpanda Kafka + ElasticMQ SQS/DLQ + Redis + aws-sim + k3d).",
    badge: "Live Status",
    accent: "#10b981",
    body: `
      <div class="card" style="margin-bottom:1rem;display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap">
        <div style="font-size:0.86rem;color:#d4d4d8">
          Open any demo app below to break it, then watch the incident correlate and heal in
          <a href="http://localhost:3000" target="_blank" style="color:#34d399">Keel Control Plane (Staging)</a>.
        </div>
        <div class="btns" style="margin:0">
          <a href="https://localhost:8080" target="_blank" style="text-decoration:none"><button>ArgoCD UI ↗</button></a>
          <button onclick="resetAll()">Reset All Apps</button>
        </div>
      </div>
      <div class="grid" id="cards">Loading live status…</div>
    `,
    script: `
      async function refresh() {
        const res = await fetch('/api/status');
        const data = await res.json();
        const allOk = data.apps.every(a => a.reachable && a.healthy);
        document.getElementById('status-dot').style.background = allOk ? '#10b981' : '#f59e0b';
        document.getElementById('status-badge').textContent = allOk ? 'All 5 Healthy' : 'Incident Active / Offline';

        document.getElementById('cards').innerHTML = data.apps.map(a => {
          const stateText = !a.reachable ? 'Offline' : (a.healthy ? 'Healthy' : 'Broken / Incident Active');
          const cls = !a.reachable ? 'warn' : (a.healthy ? 'ok' : 'err');
          const details = [];
          if (a.summary?.version) details.push('Release: ' + a.summary.version);
          if (typeof a.summary?.dlqDepth === 'number') details.push('SQS DLQ: ' + a.summary.dlqDepth);
          if (typeof a.summary?.activeSessions === 'number') details.push('Sessions: ' + a.summary.activeSessions);
          return \`
            <div class="card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem">
                <h2 style="margin:0">\${a.name}</h2>
                <span class="v \${cls}">\${stateText}</span>
              </div>
              <p style="font-size:0.82rem;color:#a1a1aa;margin:0.55rem 0">\${a.tests}</p>
              \${details.length ? '<div class="v" style="color:#d4d4d8;margin-bottom:0.65rem">' + details.join(' · ') + '</div>' : ''}
              <div class="btns">
                <a href="\${a.publicUrl}" target="_blank" style="text-decoration:none">
                  <button class="primary">Open Chaos UI (\${a.publicUrl.replace('http://','')}) ↗</button>
                </a>
              </div>
            </div>
          \`;
        }).join('');
      }
      async function resetAll() {
        await fetch('/api/reset-all', { method: 'POST' });
        await refresh();
      }
      refresh();
      setInterval(refresh, 2000);
    `,
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (req.method === "GET" && url.pathname === "/") {
    return sendHtml(res, renderHub());
  }

  if (req.method === "GET" && url.pathname === "/api/status") {
    const results = await Promise.all(APPS.map(probe));
    return sendJson(res, 200, { apps: results });
  }

  if (req.method === "POST" && url.pathname === "/api/reset-all") {
    const settled = await Promise.allSettled(
      APPS.map((a) =>
        fetch(`${a.internalUrl}/chaos/reset`, {
          method: "POST",
          signal: AbortSignal.timeout(3_000),
        })
      )
    );
    return sendJson(res, 200, {
      resetAttempted: APPS.length,
      succeeded: settled.filter((s) => s.status === "fulfilled").length,
    });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[demo-hub] Keel 5-App Demo Hub listening on http://localhost:${PORT}`);
});
