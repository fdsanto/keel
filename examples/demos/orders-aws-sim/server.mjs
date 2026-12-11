import crypto from "node:crypto";
import http from "node:http";
import {
  emitAwsEventBridge,
  emitAwsSnsAlarm,
  emitDatadogAlert,
  renderPageShell,
  sendHtml,
  sendJson,
} from "../shared/keel-client.mjs";

const PORT = Number(process.env.PORT ?? 4105);
const AWS_SIM_URL = (process.env.AWS_SIM_URL ?? "http://aws-sim:4566").replace(
  /\/+$/,
  ""
);

const events = [];
function logEvent(message, meta = null) {
  events.unshift({
    at: new Date().toISOString(),
    message,
    ...(meta ? { meta } : {}),
  });
  if (events.length > 25) events.length = 25;
}

async function fetchAwsState() {
  try {
    const res = await fetch(`${AWS_SIM_URL}/state`, {
      signal: AbortSignal.timeout(3_000),
    });
    return await res.json();
  } catch {
    return null;
  }
}

function summarize(aws) {
  const ecsTaskDef =
    aws?.ecsServices?.["staging-cluster/orders-api"]?.taskDefinition ?? "orders-api:1";
  const lambdaVersion =
    aws?.lambdaAliases?.["pdf-generator:live"]?.functionVersion ?? "1";
  const rds = aws?.rdsInstances?.["orders-primary-db"] ?? {
    parameterGroup: "default.mysql8.0",
    status: "available",
  };
  const ecsHealthy = !ecsTaskDef.includes("broken");
  const lambdaHealthy = lambdaVersion === "1";
  const rdsHealthy = rds.status === "available";
  return {
    healthy: ecsHealthy && lambdaHealthy && rdsHealthy,
    ecsTaskDef,
    ecsHealthy,
    lambdaVersion,
    lambdaHealthy,
    rds,
    rdsHealthy,
    auditLog: (aws?.auditLog ?? []).slice(0, 12),
  };
}

function renderUi() {
  return renderPageShell({
    title: "Demo 5 · Orders AWS Sim (ECS + Lambda + RDS Guardrail)",
    subtitle:
      "Backed by local aws-sim (:4566) speaking real SigV4 AWS APIs. Tests ECS task rollback, Lambda alias shift, and hard-blocked stateful RDS/IAM mutations.",
    badge: "Healthy",
    accent: "#10b981",
    body: `
      <div class="grid">
        <div class="card">
          <h2>Live Local AWS State (:4566)</h2>
          <div class="kv"><span class="k">ECS staging-cluster/orders-api</span><span class="v" id="ecs-v">—</span></div>
          <div class="kv"><span class="k">Lambda pdf-generator:live</span><span class="v" id="lam-v">—</span></div>
          <div class="kv"><span class="k">RDS orders-primary-db</span><span class="v" id="rds-v">—</span></div>
          <div class="btns">
            <button class="primary" onclick="testEndpoint('/api/orders')">Test ECS /api/orders</button>
            <button class="primary" onclick="testEndpoint('/api/pdf')">Test Lambda /api/pdf</button>
            <button onclick="callApi('/chaos/reset')">Reset All AWS State</button>
          </div>
        </div>
        <div class="card">
          <h2>Chaos Triggers</h2>
          <p style="font-size:0.84rem;color:#a1a1aa;margin:0 0 0.65rem">
            ECS & Lambda roll back via Keel's real SigV4 AwsEventBridgeRollbackExecutor. RDS mutation is hard-blocked as stateful.
          </p>
          <div class="btns">
            <button class="danger" onclick="callApi('/chaos/break-ecs')">
              1. Deploy Broken ECS Task (orders-api:2-broken)
            </button>
            <button class="danger" onclick="callApi('/chaos/break-lambda')">
              2. Shift Lambda Alias (pdf-generator:live -> v2)
            </button>
            <button class="amber" onclick="callApi('/chaos/break-rds-stateful')">
              3. Stateful RDS ModifyDBInstance (Hard-Block)
            </button>
          </div>
          <pre id="out">Click a button to test…</pre>
        </div>
      </div>
      <div class="card" style="margin-top:1rem">
        <h2>aws-sim SigV4 Wire Audit Log</h2>
        <pre id="audit">Loading…</pre>
      </div>
    `,
    script: `
      async function refresh() {
        const res = await fetch('/health');
        const d = await res.json();
        document.getElementById('status-dot').style.background = d.healthy ? '#10b981' : '#ef4444';
        document.getElementById('status-badge').textContent = d.healthy ? 'All AWS Services Healthy' : 'Degraded AWS Resource';
        const ev = document.getElementById('ecs-v');
        ev.textContent = d.ecsTaskDef;
        ev.className = 'v ' + (d.ecsHealthy ? 'ok' : 'err');
        const lv = document.getElementById('lam-v');
        lv.textContent = 'v' + d.lambdaVersion;
        lv.className = 'v ' + (d.lambdaHealthy ? 'ok' : 'err');
        const rv = document.getElementById('rds-v');
        rv.textContent = d.rds.status + ' (' + d.rds.parameterGroup + ')';
        rv.className = 'v ' + (d.rdsHealthy ? 'ok' : 'warn');
        document.getElementById('audit').textContent = JSON.stringify(d.auditLog, null, 2);
      }
      async function callApi(path) {
        document.getElementById('out').textContent = 'Calling ' + path + '...';
        const res = await fetch(path, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
        document.getElementById('out').textContent = JSON.stringify(await res.json(), null, 2);
        await refresh();
      }
      async function testEndpoint(path) {
        const res = await fetch(path);
        document.getElementById('out').textContent = 'HTTP ' + res.status + '\\n' + JSON.stringify(await res.json(), null, 2);
      }
      refresh();
      setInterval(refresh, 1500);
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
    const aws = await fetchAwsState();
    return sendJson(res, 200, { ok: true, ...summarize(aws), events });
  }

  if (req.method === "GET" && url.pathname === "/api/orders") {
    const summary = summarize(await fetchAwsState());
    if (!summary.ecsHealthy) {
      return sendJson(res, 500, {
        error: `orders-api crashed on ${summary.ecsTaskDef}`,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      taskDefinition: summary.ecsTaskDef,
      orders: [{ id: "ORD-101", status: "confirmed" }],
    });
  }

  if (req.method === "GET" && url.pathname === "/api/pdf") {
    const summary = summarize(await fetchAwsState());
    if (!summary.lambdaHealthy) {
      return sendJson(res, 500, {
        error: `pdf-generator Lambda v${summary.lambdaVersion} OOMKilled`,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      functionVersion: summary.lambdaVersion,
      pdfUrl: "s3://demo-invoices/inv-101.pdf",
    });
  }

  // Chaos 1: Break ECS orders-api task definition
  if (req.method === "POST" && url.pathname === "/chaos/break-ecs") {
    await fetch(`${AWS_SIM_URL}/admin/ecs-deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cluster: "staging-cluster",
        service: "orders-api",
        taskDefinition: "orders-api:2-broken",
      }),
    });

    const ebRes = await emitAwsEventBridge({
      id: `eb-orders-ecs-${crypto.randomUUID()}`,
      time: new Date().toISOString(),
      source: "aws.ecs",
      region: "us-east-1",
      detail: {
        eventSource: "ecs.amazonaws.com",
        eventName: "UpdateService",
        service: "orders-api",
        requestParameters: {
          cluster: "staging-cluster",
          service: "orders-api",
          taskDefinition: "orders-api:2-broken",
        },
        previousState: { taskDefinition: "orders-api:1" },
      },
    });

    const ddRes = await emitDatadogAlert({
      service: "orders-api",
      title: "[P1] ECS orders-api 5xx spike after orders-api:2-broken deploy",
      priority: "p1",
      errorRate: 0.88,
      link: "http://localhost:4105",
    });

    logEvent("Chaos triggered: ECS orders-api:2-broken + Datadog P0");
    return sendJson(res, 200, {
      scenario: "aws_ecs_task_rollback",
      expectedAction: "aws_eventbridge:revert_ecs_task -> orders-api:1",
      ebRes,
      ddRes,
    });
  }

  // Chaos 2: Shift Lambda pdf-generator:live alias -> v2
  if (req.method === "POST" && url.pathname === "/chaos/break-lambda") {
    await fetch(`${AWS_SIM_URL}/admin/lambda-deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        functionName: "pdf-generator",
        aliasName: "live",
        functionVersion: "2",
      }),
    });

    const ebRes = await emitAwsEventBridge({
      id: `eb-lambda-pdf-${crypto.randomUUID()}`,
      time: new Date().toISOString(),
      source: "aws.lambda",
      region: "us-east-1",
      detail: {
        eventSource: "lambda.amazonaws.com",
        eventName: "UpdateAlias20150331",
        service: "pdf-generator",
        requestParameters: {
          functionName: "pdf-generator",
          name: "live",
          functionVersion: "2",
        },
        previousState: {
          aliasName: "live",
          functionVersion: "1",
        },
      },
    });

    const snsRes = await emitAwsSnsAlarm({
      alarmName: "pdf-generator-lambda-errors",
      reason: "Lambda invocation error rate 94% on pdf-generator:live v2",
      service: "pdf-generator",
      namespace: "AWS/Lambda",
      metricName: "Errors",
      dimensions: [{ name: "FunctionName", value: "pdf-generator" }],
    });

    logEvent("Chaos triggered: Lambda pdf-generator:live -> v2 + CloudWatch SNS Alarm");
    return sendJson(res, 200, {
      scenario: "aws_lambda_alias_rollback",
      expectedAction: "aws_eventbridge:revert_lambda_alias -> v1",
      ebRes,
      snsRes,
    });
  }

  // Chaos 3: Stateful RDS mutation -> Keel MUST hard-block auto-heal!
  if (req.method === "POST" && url.pathname === "/chaos/break-rds-stateful") {
    await fetch(`${AWS_SIM_URL}/admin/rds-mutate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dbInstanceIdentifier: "orders-primary-db",
        parameterGroup: "broken-strict-sql-mode",
      }),
    });

    const ebRes = await emitAwsEventBridge({
      id: `eb-rds-mutate-${crypto.randomUUID()}`,
      time: new Date().toISOString(),
      source: "aws.rds",
      region: "us-east-1",
      detail: {
        eventSource: "rds.amazonaws.com",
        eventName: "ModifyDBInstance",
        service: "orders-primary-db",
        requestParameters: {
          dBInstanceIdentifier: "orders-primary-db",
          dBParameterGroupName: "broken-strict-sql-mode",
        },
      },
    });

    const snsRes = await emitAwsSnsAlarm({
      alarmName: "orders-primary-db-connection-failures",
      reason: "RDS SQL errors spiked immediately after ModifyDBInstance",
      service: "orders-primary-db",
      namespace: "AWS/RDS",
      metricName: "DatabaseConnections",
      severity: "p0",
      dimensions: [{ name: "DBInstanceIdentifier", value: "orders-primary-db" }],
    });

    logEvent("Chaos triggered: Stateful RDS ModifyDBInstance (must be HARD-BLOCKED)");
    return sendJson(res, 200, {
      scenario: "aws_rds_stateful_hard_block",
      expectedOutcome: "Surfaced as #1 culprit; modify_stateful_infra HARD-BLOCKED",
      ebRes,
      snsRes,
    });
  }

  if (req.method === "POST" && url.pathname === "/chaos/reset") {
    await fetch(`${AWS_SIM_URL}/admin/reset`, { method: "POST" });
    logEvent("Reset all aws-sim resources to healthy state");
    return sendJson(res, 200, { reset: true });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[orders-aws-sim] Demo 5 listening on :${PORT} (aws-sim -> ${AWS_SIM_URL})`);
});
