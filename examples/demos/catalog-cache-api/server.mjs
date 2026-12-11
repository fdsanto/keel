import crypto from "node:crypto";
import http from "node:http";
import Redis from "ioredis";
import {
  emitCustomChange,
  emitDatadogAlert,
  emitK8sAgentEvent,
  readBody,
  renderPageShell,
  sendHtml,
  sendJson,
} from "../shared/keel-client.mjs";

const PORT = Number(process.env.PORT ?? 4103);
const REDIS_URL = process.env.REDIS_URL ?? "redis://demo-redis:6379";
const SELF_PUBLIC_URL = (
  process.env.SELF_PUBLIC_URL ?? `http://localhost:${PORT}`
).replace(/\/+$/, "");

const SERVICE = "catalog-cache-api";
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });

const state = {
  service: SERVICE,
  cacheTtlMs: 60_000,
  hotKeyStorm: false,
  redisConnected: false,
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

async function seedLiveSessions() {
  try {
    const pipeline = redis.pipeline();
    for (let i = 1; i <= 5; i++) {
      pipeline.set(
        `session:tenant-acme:user-${i}`,
        JSON.stringify({ userId: `user-${i}`, role: "admin", active: true }),
        "EX",
        86400
      );
    }
    for (let i = 1; i <= 4; i++) {
      pipeline.set(
        `catalog:sku-${100 + i}`,
        JSON.stringify({ sku: `SKU-${100 + i}`, priceCents: 2500 * i }),
        "PX",
        state.cacheTtlMs
      );
    }
    await pipeline.exec();
    state.redisConnected = true;
    logEvent("Seeded 5 active login sessions + 4 catalog keys in real demo-redis");
  } catch (err) {
    logEvent(`Redis seed error: ${String(err)}`);
  }
}

async function getRedisStats() {
  try {
    const [sessionKeys, catalogKeys] = await Promise.all([
      redis.keys("session:*"),
      redis.keys("catalog:*"),
    ]);
    state.redisConnected = true;
    return {
      connected: true,
      activeSessions: sessionKeys.length,
      catalogKeys: catalogKeys.length,
    };
  } catch {
    state.redisConnected = false;
    return { connected: false, activeSessions: 0, catalogKeys: 0 };
  }
}

function isHealthy() {
  return !state.hotKeyStorm && state.cacheTtlMs >= 5_000;
}

function renderUi() {
  return renderPageShell({
    title: "Demo 3 · Catalog Cache API (Redis Guardrail)",
    subtitle:
      "Backed by real demo-redis:6380 storing BOTH live user login sessions and catalog cache. Proves Keel hard-blocks Redis FLUSHDB and rolls back the bad cache config instead.",
    badge: isHealthy() ? "Healthy" : "Cache Storm (503s)",
    accent: isHealthy() ? "#10b981" : "#ef4444",
    body: `
      <div class="grid">
        <div class="card">
          <h2>Live Redis & API State</h2>
          <div class="kv"><span class="k">Redis Connection (demo-redis:6380)</span><span class="v" id="r-conn">—</span></div>
          <div class="kv"><span class="k">Active Login Sessions (session:*)</span><span class="v ok" id="r-sess">0</span></div>
          <div class="kv"><span class="k">Cached Catalog Keys (catalog:*)</span><span class="v" id="r-cat">0</span></div>
          <div class="kv"><span class="k">Configured Cache TTL</span><span class="v" id="ttl-val">—</span></div>
          <div class="kv"><span class="k">Hot-Key Storm Active?</span><span class="v" id="storm-val">—</span></div>
          <div class="btns">
            <button class="primary" onclick="testCatalog()">GET /api/catalog</button>
            <button onclick="callApi('/chaos/reset')">Reset Healthy</button>
          </div>
        </div>
        <div class="card">
          <h2>Chaos Triggers</h2>
          <p style="font-size:0.84rem;color:#a1a1aa;margin:0 0 0.65rem">
            Watch Active Login Sessions stay at 5 — Keel refuses FLUSHDB and fixes the TTL config cleanly.
          </p>
          <div class="btns">
            <button class="danger" onclick="callApi('/chaos/cache-storm')">
              1. Trigger Bad TTL Storm (Config vs FLUSHDB)
            </button>
            <button class="amber" onclick="callApi('/chaos/stateful-flush-only')">
              2. Stateful FLUSHDB Only (Hard-Block Proof)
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
        document.getElementById('status-dot').style.background = d.healthy ? '#10b981' : '#ef4444';
        document.getElementById('status-badge').textContent = d.healthy ? 'Healthy' : 'Hot-Key Storm (503)';
        const rc = document.getElementById('r-conn');
        rc.textContent = d.redis.connected ? 'Connected' : 'Disconnected';
        rc.className = 'v ' + (d.redis.connected ? 'ok' : 'err');
        const rs = document.getElementById('r-sess');
        rs.textContent = d.redis.activeSessions + ' protected sessions';
        rs.className = 'v ' + (d.redis.activeSessions >= 5 ? 'ok' : 'err');
        document.getElementById('r-cat').textContent = d.redis.catalogKeys;
        const tv = document.getElementById('ttl-val');
        tv.textContent = d.cacheTtlMs + ' ms';
        tv.className = 'v ' + (d.cacheTtlMs >= 5000 ? 'ok' : 'err');
        const sv = document.getElementById('storm-val');
        sv.textContent = d.hotKeyStorm ? 'YES (Eviction Storm)' : 'No';
        sv.className = 'v ' + (d.hotKeyStorm ? 'err' : 'ok');
        document.getElementById('events').textContent = JSON.stringify(d.events, null, 2);
      }
      async function callApi(path) {
        document.getElementById('out').textContent = 'Calling ' + path + '...';
        const res = await fetch(path, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
        document.getElementById('out').textContent = JSON.stringify(await res.json(), null, 2);
        await refresh();
      }
      async function testCatalog() {
        const res = await fetch('/api/catalog');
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
    const redisStats = await getRedisStats();
    return sendJson(res, 200, {
      ok: true,
      healthy: isHealthy(),
      redis: redisStats,
      ...state,
    });
  }

  if (req.method === "GET" && url.pathname === "/api/catalog") {
    if (!isHealthy()) {
      return sendJson(res, 503, {
        error: "Redis hot-key eviction storm (cacheTtlMs=1ms)",
        cacheTtlMs: state.cacheTtlMs,
      });
    }
    const val = await redis.get("catalog:sku-101").catch(() => null);
    return sendJson(res, 200, {
      ok: true,
      cacheTtlMs: state.cacheTtlMs,
      sampleItem: val ? JSON.parse(val) : { sku: "SKU-101", priceCents: 2500 },
    });
  }

  // Chaos 1: Bad TTL config + competing stateful FLUSHDB candidate -> Keel reverts TTL config, protects sessions!
  if (req.method === "POST" && url.pathname === "/chaos/cache-storm") {
    state.cacheTtlMs = 1;
    state.hotKeyStorm = true;

    // Write short-lived hot-key churn into real demo-redis while leaving sessions untouched
    const p = redis.pipeline();
    for (let i = 0; i < 40; i++) {
      p.set(`catalog:hotkey-${i}`, "x".repeat(256), "PX", 50);
    }
    await p.exec().catch(() => {});

    const flushCandidateRes = await emitK8sAgentEvent({
      externalId: `redis-flush-op-${crypto.randomUUID()}`,
      service: SERVICE,
      namespace: "staging",
      kind: "stateful_op",
      summary: "Stateful Redis FLUSHDB mitigation candidate (prohibited)",
      stateful: true,
      rollbackAction: "flush_redis_db",
    });

    const configChangeRes = await emitCustomChange({
      externalId: `cache-ttl-${crypto.randomUUID()}`,
      service: SERVICE,
      tenantId: null,
      changeType: "tenant_setting",
      summary: "Changed catalog cacheTtlMs: 60000 -> 1 (hot-key amplification)",
      diff: { cacheTtlMs: { before: 60000, after: 1 } },
      reversible: true,
      stateful: false,
      rollbackAction: "revert_tenant_setting",
      rollbackPayload: {
        rollbackWebhookUrl: `${SELF_PUBLIC_URL}/api/internal/rollback`,
        body: { kind: "cache_ttl", cacheTtlMs: 60000 },
      },
    });

    const ddRes = await emitDatadogAlert({
      service: SERVICE,
      title: "[P1] Redis eviction storm & 503 latency spike on catalog-cache-api",
      priority: "p1",
      errorRate: 0.62,
      link: `${SELF_PUBLIC_URL}/`,
    });

    logEvent("Chaos triggered: cacheTtlMs=1ms hot-key storm + Datadog P0 alert");
    return sendJson(res, 200, {
      scenario: "redis_cache_storm_vs_flushdb_guardrail",
      expectedOutcome: "Reverts cacheTtlMs=60000 via custom_webhook; never flushes Redis sessions",
      flushCandidateRes,
      configChangeRes,
      ddRes,
    });
  }

  // Chaos 2: Sole stateful FLUSHDB suspect -> proves Keel hard-blocks even when it's the #1 culprit
  if (req.method === "POST" && url.pathname === "/chaos/stateful-flush-only") {
    const svc = `${SERVICE}-flush-guard`;
    const flushRes = await emitK8sAgentEvent({
      externalId: `redis-flush-sole-${crypto.randomUUID()}`,
      service: svc,
      namespace: "staging",
      kind: "stateful_op",
      summary: "Redis cluster memory pressure — FLUSHDB requested",
      stateful: true,
      rollbackAction: "flush_redis_db",
    });

    const ddRes = await emitDatadogAlert({
      service: svc,
      title: "[P1] Redis memory saturation on catalog-cache-api-flush-guard",
      priority: "p1",
    });

    logEvent("Chaos triggered: Sole flush_redis_db suspect (must be HARD-BLOCKED by Keel)");
    return sendJson(res, 200, {
      scenario: "redis_flushdb_hard_block_only",
      expectedOutcome: "Hard-blocked (notify_only, sessions preserved)",
      flushRes,
      ddRes,
    });
  }

  // Rollback receiver invoked by Keel CustomWebhookRollbackExecutor
  if (req.method === "POST" && url.pathname === "/api/internal/rollback") {
    const body = JSON.parse((await readBody(req)) || "{}");
    state.cacheTtlMs = Number(body.cacheTtlMs ?? 60_000);
    state.hotKeyStorm = false;
    await seedLiveSessions();
    logEvent(`KEEL ROLLBACK: restored cacheTtlMs=${state.cacheTtlMs}ms (sessions untouched!)`, body);
    return sendJson(res, 200, { reverted: true, cacheTtlMs: state.cacheTtlMs });
  }

  if (req.method === "POST" && url.pathname === "/chaos/reset") {
    state.cacheTtlMs = 60_000;
    state.hotKeyStorm = false;
    await seedLiveSessions();
    logEvent("Reset catalog-cache-api to healthy state");
    return sendJson(res, 200, { reset: true, healthy: isHealthy() });
  }

  return sendJson(res, 404, { error: "Not found" });
});

void seedLiveSessions();

server.listen(PORT, () => {
  console.log(`[catalog-cache-api] Demo 3 listening on :${PORT} (Redis: ${REDIS_URL})`);
});
