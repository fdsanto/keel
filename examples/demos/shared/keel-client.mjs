import crypto from "node:crypto";

export const KEEL_BASE_URL = (
  process.env.KEEL_BASE_URL ?? "http://host.docker.internal:3000"
).replace(/\/+$/, "");
export const KEEL_ENV_SLUG = process.env.KEEL_ENV_SLUG ?? "staging";

export const DEMO_SECRETS = {
  sentry: process.env.KEEL_SENTRY_SECRET ?? "whsec_demo_sentry",
  datadog: process.env.KEEL_DATADOG_SECRET ?? "whsec_demo_datadog",
  aws_sns: process.env.KEEL_AWS_SNS_SECRET ?? "whsec_demo_aws_sns",
  launchdarkly: process.env.KEEL_LD_SECRET ?? "whsec_demo_launchdarkly",
  custom_webhook: process.env.KEEL_CUSTOM_SECRET ?? "whsec_demo_custom",
  github: process.env.KEEL_GITHUB_SECRET ?? "whsec_demo_github",
  argocd: process.env.KEEL_ARGOCD_SECRET ?? "whsec_demo_argocd",
  k8s_agent: process.env.KEEL_K8S_AGENT_SECRET ?? "whsec_demo_k8s_agent",
  aws_eventbridge: process.env.KEEL_AWS_EB_SECRET ?? "whsec_demo_aws_eb",
};

export function hmacHex(rawBody, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest("hex");
}

async function postJson(url, payload, headers) {
  const rawBody = JSON.stringify(payload);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers(rawBody),
      },
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { ok: res.ok, status: res.status, body };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function emitCustomChange(event) {
  return postJson(`${KEEL_BASE_URL}/api/v1/${KEEL_ENV_SLUG}/events`, event, (raw) => ({
    "X-Keel-Signature": `sha256=${hmacHex(raw, DEMO_SECRETS.custom_webhook)}`,
  }));
}

export function emitLaunchDarklyChange({
  flagKey,
  service,
  projectKey = "default",
  environmentKey = "staging",
  enabled = true,
  tenantId = null,
  actor = "demo@keel.local",
}) {
  const payload = {
    _id: `ld-${crypto.randomUUID()}`,
    date: Date.now(),
    kind: "flag",
    title: `${actor} turned ${enabled ? "ON" : "OFF"} flag ${flagKey}`,
    titleVerb: enabled ? "turned on" : "turned off",
    member: { email: actor },
    accesses: [
      {
        action: enabled ? "updateOn" : "updateOff",
        resource: `proj/${projectKey}:env/${environmentKey}:flag/${flagKey}`,
      },
    ],
    target: {
      name: flagKey,
      key: flagKey,
      projectKey,
      environmentKey,
      service,
      tenantId,
      tags: [`service:${service}`],
    },
    previousVersion: { on: !enabled },
    currentVersion: { on: enabled },
  };
  return postJson(
    `${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/launchdarkly`,
    payload,
    (raw) => ({
      "x-ld-signature": hmacHex(raw, DEMO_SECRETS.launchdarkly),
    })
  );
}

export function emitAwsEventBridge(event) {
  return postJson(
    `${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/aws_eventbridge`,
    event,
    (raw) => ({
      "x-keel-signature": `sha256=${hmacHex(raw, DEMO_SECRETS.aws_eventbridge)}`,
    })
  );
}

export function emitK8sAgentEvent(event) {
  return postJson(
    `${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/k8s_agent`,
    event,
    (raw) => ({
      "x-keel-signature": `sha256=${hmacHex(raw, DEMO_SECRETS.k8s_agent)}`,
    })
  );
}

export function emitSentryAlert({
  service,
  title,
  tenantId = null,
  level = "fatal",
  errorRate = 0.65,
}) {
  const payload = {
    action: "triggered",
    data: {
      event: {
        event_id: `sentry-${crypto.randomUUID()}`,
        title,
        level,
        datetime: new Date().toISOString(),
        project_slug: service,
        tags: [
          ["service", service],
          ...(tenantId ? [["tenant_id", tenantId]] : []),
        ],
        extra: { error_rate: errorRate },
      },
    },
  };
  return postJson(
    `${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/sentry`,
    payload,
    (raw) => ({
      "sentry-hook-signature": hmacHex(raw, DEMO_SECRETS.sentry),
      "sentry-hook-resource": "event_alert",
    })
  );
}

export function emitDatadogAlert({
  service,
  title,
  priority = "p1",
  tenantId = null,
  errorRate = 0.55,
  link = "http://localhost:4100",
}) {
  const payload = {
    id: `dd-${crypto.randomUUID()}`,
    alert_id: Math.floor(10000 + Math.random() * 90000),
    title,
    priority,
    alert_transition: "Triggered",
    date: Date.now(),
    service,
    ...(tenantId ? { tenant_id: tenantId } : {}),
    error_rate: errorRate,
    tags: [
      `service:${service}`,
      `env:${KEEL_ENV_SLUG}`,
      ...(tenantId ? [`tenant_id:${tenantId}`] : []),
    ],
    link,
  };
  return postJson(
    `${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/datadog`,
    payload,
    (raw) => ({
      "x-datadog-signature": hmacHex(raw, DEMO_SECRETS.datadog),
    })
  );
}

export function emitAwsSnsAlarm({
  alarmName,
  reason,
  service,
  namespace = "AWS/SQS",
  metricName = "ApproximateNumberOfMessagesVisible",
  severity = "p0",
  dimensions = [],
}) {
  const payload = {
    Type: "Notification",
    MessageId: `sns-${crypto.randomUUID()}`,
    TopicArn: "arn:aws:sns:us-east-1:000000000000:keel-demo-alarms",
    Timestamp: new Date().toISOString(),
    Message: JSON.stringify({
      AlarmName: alarmName,
      NewStateValue: "ALARM",
      NewStateReason: reason,
      Service: service,
      Severity: severity,
      Region: "us-east-1",
      Trigger: {
        Namespace: namespace,
        MetricName: metricName,
        Dimensions: dimensions,
      },
    }),
  };
  return postJson(
    `${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/aws_sns`,
    payload,
    (raw) => ({
      "x-keel-signature": `sha256=${hmacHex(raw, DEMO_SECRETS.aws_sns)}`,
    })
  );
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
  });
  res.end(JSON.stringify(data, null, 2));
}

export function sendHtml(res, html) {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

export function renderPageShell({ title, subtitle, badge, accent = "#10b981", body, script }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title} — Keel Demo</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #09090b; color: #f4f4f5; line-height: 1.5; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 1.75rem 1.25rem 3rem; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin-bottom: 1.25rem; flex-wrap: wrap; }
    .nav { display: flex; gap: 0.75rem; font-size: 0.85rem; }
    .nav a { color: #a1a1aa; text-decoration: none; padding: 0.3rem 0.65rem; border: 1px solid #27272a; border-radius: 6px; }
    .nav a:hover { color: #f4f4f5; border-color: #3f3f46; }
    h1 { margin: 0; font-size: 1.45rem; letter-spacing: -0.02em; }
    .sub { color: #a1a1aa; font-size: 0.9rem; margin-top: 0.25rem; }
    .badge { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.2rem 0.6rem; border-radius: 999px; font-size: 0.75rem; font-weight: 600; border: 1px solid #27272a; background: #18181b; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: ${accent}; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem; margin-top: 1rem; }
    .card { background: #111113; border: 1px solid #27272a; border-radius: 10px; padding: 1.15rem; }
    .card h2 { margin: 0 0 0.6rem; font-size: 0.95rem; color: #e4e4e7; }
    .kv { display: flex; justify-content: space-between; gap: 0.75rem; padding: 0.35rem 0; border-bottom: 1px solid #1f1f23; font-size: 0.85rem; }
    .kv:last-child { border-bottom: 0; }
    .k { color: #a1a1aa; }
    .v { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.82rem; }
    .ok { color: #34d399; }
    .err { color: #f87171; }
    .warn { color: #fbbf24; }
    .btns { display: flex; flex-wrap: wrap; gap: 0.55rem; margin-top: 0.8rem; }
    button { background: #27272a; color: #f4f4f5; border: 1px solid #3f3f46; border-radius: 7px; padding: 0.5rem 0.85rem; font-size: 0.83rem; font-weight: 600; cursor: pointer; }
    button:hover { background: #3f3f46; }
    button.danger { background: #450a0a; border-color: #991b1b; color: #fecaca; }
    button.danger:hover { background: #7f1d1d; }
    button.primary { background: #064e3b; border-color: #047857; color: #d1fae5; }
    button.primary:hover { background: #065f46; }
    button.amber { background: #451a03; border-color: #b45309; color: #fde68a; }
    button.amber:hover { background: #78350f; }
    pre { background: #09090b; border: 1px solid #27272a; border-radius: 8px; padding: 0.85rem; font-size: 0.78rem; overflow: auto; max-height: 280px; margin: 0.75rem 0 0; color: #d4d4d8; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div>
        <div style="display:flex;align-items:center;gap:0.65rem;flex-wrap:wrap">
          <h1>${title}</h1>
          <span class="badge"><span class="dot" id="status-dot"></span><span id="status-badge">${badge}</span></span>
        </div>
        <div class="sub">${subtitle}</div>
      </div>
      <div class="nav">
        <a href="http://localhost:4100">Demo Hub</a>
        <a href="http://localhost:3000" target="_blank">Keel Control Plane ↗</a>
      </div>
    </div>
    ${body}
  </div>
  <script>${script}</script>
</body>
</html>`;
}
