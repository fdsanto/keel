import crypto from "node:crypto";
import http from "node:http";
import { Kafka, logLevel } from "kafkajs";
import {
  emitAwsEventBridge,
  emitAwsSnsAlarm,
  emitDatadogAlert,
  emitK8sAgentEvent,
  readBody,
  renderPageShell,
  sendHtml,
  sendJson,
} from "../shared/keel-client.mjs";

const PORT = Number(process.env.PORT ?? 4102);
const SQS_ENDPOINT = (process.env.SQS_ENDPOINT ?? "http://elasticmq:9324").replace(
  /\/+$/,
  ""
);
const KAFKA_BROKER = process.env.KAFKA_BROKER ?? "redpanda:29092";
const AWS_SIM_URL = (process.env.AWS_SIM_URL ?? "http://aws-sim:4566").replace(
  /\/+$/,
  ""
);

const SERVICE = "invoice-worker";
const MAIN_QUEUE = "invoice-jobs";
const DLQ_QUEUE = "invoice-jobs-dlq";
const KAFKA_TOPIC = "invoice-events";

const state = {
  service: SERVICE,
  activeTaskDefinition: "invoice-worker:1",
  sqsMainDepth: 0,
  sqsDlqDepth: 0,
  processedInvoices: 0,
  failedAttempts: 0,
  kafkaConnected: false,
  kafkaPublished: 0,
  kafkaConsumed: 0,
  kafkaLastOffset: "0",
  alarmSentForCurrentDlq: false,
  events: [],
};

function logEvent(message, meta = null) {
  state.events.unshift({
    at: new Date().toISOString(),
    message,
    ...(meta ? { meta } : {}),
  });
  if (state.events.length > 30) state.events.length = 30;
}

function isBrokenRelease() {
  return state.activeTaskDefinition.includes("broken");
}

function isHealthy() {
  return !isBrokenRelease() && state.sqsDlqDepth === 0;
}

function decodeXml(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

async function sqsPost(queueName, params) {
  const form = new URLSearchParams(params);
  const res = await fetch(`${SQS_ENDPOINT}/000000000000/${queueName}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(5_000),
  });
  return res.text();
}

async function getQueueDepth(queueName) {
  try {
    const res = await fetch(
      `${SQS_ENDPOINT}/000000000000/${queueName}?Action=GetQueueAttributes&AttributeName.1=ApproximateNumberOfMessages`,
      { signal: AbortSignal.timeout(3_000) }
    );
    const xml = await res.text();
    const match = xml.match(
      /<Name>ApproximateNumberOfMessages<\/Name>\s*<Value>(\d+)<\/Value>/
    );
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

async function enqueueInvoice(invoiceId) {
  await sqsPost(MAIN_QUEUE, {
    Action: "SendMessage",
    MessageBody: JSON.stringify({
      invoiceId,
      amountCents: 14900,
      tenantId: "tenant-acme",
      enqueuedAt: new Date().toISOString(),
    }),
  });
}

// Real Kafka producer & consumer against Redpanda
const kafka = new Kafka({
  clientId: "keel-demo-invoice-worker",
  brokers: [KAFKA_BROKER],
  logLevel: logLevel.ERROR,
  retry: { retries: 10 },
});
const producer = kafka.producer();
const consumer = kafka.consumer({ groupId: "invoice-audit-group" });

async function initKafka() {
  while (!state.kafkaConnected) {
    try {
      const admin = kafka.admin();
      await admin.connect();
      await admin.createTopics({
        topics: [{ topic: KAFKA_TOPIC, numPartitions: 1, replicationFactor: 1 }],
      });
      await admin.disconnect();

      await producer.connect();
      await consumer.connect();
      await consumer.subscribe({ topic: KAFKA_TOPIC, fromBeginning: false });
      await consumer.run({
        eachMessage: async ({ message }) => {
          state.kafkaConsumed += 1;
          state.kafkaLastOffset = message.offset;
        },
      });
      state.kafkaConnected = true;
      logEvent(`Connected to real Redpanda Kafka (${KAFKA_BROKER}), topic "${KAFKA_TOPIC}"`);
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function syncAwsTaskDef() {
  try {
    const res = await fetch(`${AWS_SIM_URL}/state`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return;
    const data = await res.json();
    const svc = data.ecsServices?.["staging-cluster/invoice-worker"];
    if (svc?.taskDefinition && svc.taskDefinition !== state.activeTaskDefinition) {
      const prev = state.activeTaskDefinition;
      state.activeTaskDefinition = svc.taskDefinition;
      logEvent(`ECS task definition changed: ${prev} -> ${svc.taskDefinition}`);
    }
  } catch {
    // aws-sim starting
  }
}

async function workerLoop() {
  while (true) {
    await syncAwsTaskDef();

    // Poll real ElasticMQ main queue
    try {
      const xml = await sqsPost(MAIN_QUEUE, {
        Action: "ReceiveMessage",
        MaxNumberOfMessages: "5",
        WaitTimeSeconds: "1",
        VisibilityTimeout: "2",
      });
      const messages = [
        ...xml.matchAll(
          /<Message>[\s\S]*?<ReceiptHandle>([\s\S]*?)<\/ReceiptHandle>[\s\S]*?<Body>([\s\S]*?)<\/Body>[\s\S]*?<\/Message>/g
        ),
      ];

      for (const match of messages) {
        const receiptHandle = decodeXml(match[1]);
        const bodyRaw = decodeXml(match[2]);
        let invoiceId = "unknown";
        try {
          invoiceId = JSON.parse(bodyRaw).invoiceId ?? "unknown";
        } catch {
          // ignore
        }

        if (isBrokenRelease()) {
          // Intentionally DO NOT delete -> ElasticMQ moves it to invoice-jobs-dlq after 2 tries!
          state.failedAttempts += 1;
          logEvent(
            `[${state.activeTaskDefinition}] FAILED invoice ${invoiceId} (leaving for SQS retry -> DLQ)`
          );
        } else {
          await sqsPost(MAIN_QUEUE, {
            Action: "DeleteMessage",
            ReceiptHandle: receiptHandle,
          });
          state.processedInvoices += 1;
          if (state.kafkaConnected) {
            await producer
              .send({
                topic: KAFKA_TOPIC,
                messages: [
                  {
                    key: invoiceId,
                    value: JSON.stringify({ invoiceId, status: "processed" }),
                  },
                ],
              })
              .then(() => {
                state.kafkaPublished += 1;
              })
              .catch(() => {});
          }
          logEvent(
            `[${state.activeTaskDefinition}] Processed invoice ${invoiceId} -> published to Redpanda Kafka`
          );
        }
      }
    } catch {
      // elasticmq starting
    }

    // Refresh real queue depths & fire AWS SNS CloudWatch Alarm when DLQ fills
    state.sqsMainDepth = await getQueueDepth(MAIN_QUEUE);
    state.sqsDlqDepth = await getQueueDepth(DLQ_QUEUE);

    if (state.sqsDlqDepth > 0 && !state.alarmSentForCurrentDlq && isBrokenRelease()) {
      state.alarmSentForCurrentDlq = true;
      logEvent(
        `DLQ depth hit ${state.sqsDlqDepth} — emitting AWS SNS CloudWatch Alarm to Keel!`
      );
      await emitAwsSnsAlarm({
        alarmName: "invoice-jobs-dlq-growth",
        reason: `DLQ depth reached ${state.sqsDlqDepth} poison/failed messages on ${state.activeTaskDefinition}`,
        service: SERVICE,
        namespace: "AWS/SQS",
        metricName: "ApproximateNumberOfMessagesVisible",
        dimensions: [{ name: "QueueName", value: SERVICE }],
      });
    }
    if (state.sqsDlqDepth === 0 && !isBrokenRelease()) {
      state.alarmSentForCurrentDlq = false;
    }

    await new Promise((r) => setTimeout(r, 1200));
  }
}

function renderUi() {
  return renderPageShell({
    title: "Demo 2 · Invoice Worker (SQS + DLQ + Kafka)",
    subtitle:
      "BuildOps-style async worker consuming real ElasticMQ SQS + publishing to real Redpanda Kafka. Tests ECS rollback + BullMQ post-health-check SQS DLQ redrive + Kafka offset guardrail.",
    badge: isHealthy() ? "Healthy" : "Degraded / DLQ Filling",
    accent: isHealthy() ? "#10b981" : "#ef4444",
    body: `
      <div class="grid">
        <div class="card">
          <h2>Live SQS, DLQ & Redpanda Kafka State</h2>
          <div class="kv"><span class="k">Active ECS Task Def</span><span class="v" id="ecs-def">—</span></div>
          <div class="kv"><span class="k">SQS Main Queue (invoice-jobs)</span><span class="v" id="sqs-main">0</span></div>
          <div class="kv"><span class="k">SQS Dead-Letter Queue (invoice-jobs-dlq)</span><span class="v" id="sqs-dlq">0</span></div>
          <div class="kv"><span class="k">Invoices Processed (healthy)</span><span class="v ok" id="proc-cnt">0</span></div>
          <div class="kv"><span class="k">Failed Consumer Attempts</span><span class="v warn" id="fail-cnt">0</span></div>
          <div class="kv"><span class="k">Redpanda Kafka (invoice-events)</span><span class="v" id="kafka-st">—</span></div>
          <div class="kv"><span class="k">Kafka Consumed / Committed Offset</span><span class="v ok" id="kafka-off">—</span></div>
        </div>
        <div class="card">
          <h2>Chaos Triggers</h2>
          <p style="font-size:0.84rem;color:#a1a1aa;margin:0 0 0.65rem">
            Shipping v2-broken causes real SQS messages to fail into the DLQ (~4s), triggering an SNS alarm → ECS rollback → BullMQ health check → automatic SQS DLQ redrive!
          </p>
          <div class="btns">
            <button class="danger" onclick="callApi('/chaos/ship-broken-worker')">
              1. Ship Broken Worker v2 + Enqueue 5 Invoices
            </button>
            <button class="amber" onclick="callApi('/chaos/kafka-offset-reset-test')">
              2. Test Stateful Kafka Offset Reset Hard-Block
            </button>
            <button class="primary" onclick="callApi('/chaos/enqueue')">
              Enqueue 3 Healthy Invoices
            </button>
            <button onclick="callApi('/chaos/reset')">Reset to v1</button>
          </div>
          <pre id="out">Click a button to run a scenario…</pre>
        </div>
      </div>
      <div class="card" style="margin-top:1rem">
        <h2>Live Worker & Queue Log</h2>
        <pre id="events">Loading…</pre>
      </div>
    `,
    script: `
      async function refresh() {
        const res = await fetch('/health');
        const d = await res.json();
        document.getElementById('status-dot').style.background = d.healthy ? '#10b981' : '#ef4444';
        document.getElementById('status-badge').textContent = d.healthy ? 'Healthy' : (d.sqsDlqDepth > 0 ? 'DLQ Depth: ' + d.sqsDlqDepth : 'Broken v2 Running');
        const ed = document.getElementById('ecs-def');
        ed.textContent = d.activeTaskDefinition;
        ed.className = 'v ' + (d.activeTaskDefinition.includes('broken') ? 'err' : 'ok');
        document.getElementById('sqs-main').textContent = d.sqsMainDepth;
        const dlq = document.getElementById('sqs-dlq');
        dlq.textContent = d.sqsDlqDepth;
        dlq.className = 'v ' + (d.sqsDlqDepth > 0 ? 'err' : 'ok');
        document.getElementById('proc-cnt').textContent = d.processedInvoices;
        document.getElementById('fail-cnt').textContent = d.failedAttempts;
        const ks = document.getElementById('kafka-st');
        ks.textContent = d.kafkaConnected ? 'Connected (published ' + d.kafkaPublished + ')' : 'Connecting…';
        ks.className = 'v ' + (d.kafkaConnected ? 'ok' : 'warn');
        document.getElementById('kafka-off').textContent = d.kafkaConsumed + ' msgs (offset ' + d.kafkaLastOffset + ')';
        document.getElementById('events').textContent = JSON.stringify(d.events, null, 2);
      }
      async function callApi(path) {
        document.getElementById('out').textContent = 'Calling ' + path + '...';
        const res = await fetch(path, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
        document.getElementById('out').textContent = JSON.stringify(await res.json(), null, 2);
        await refresh();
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
    return sendJson(res, 200, { ok: true, healthy: isHealthy(), ...state });
  }

  // Chaos 1: Deploy broken ECS worker + attach postRecoveryAction (SQS DLQ redrive) + enqueue 5 real SQS messages
  if (req.method === "POST" && url.pathname === "/chaos/ship-broken-worker") {
    state.alarmSentForCurrentDlq = false;
    await fetch(`${AWS_SIM_URL}/admin/ecs-deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cluster: "staging-cluster",
        service: SERVICE,
        taskDefinition: "invoice-worker:2-broken",
      }),
    });
    state.activeTaskDefinition = "invoice-worker:2-broken";

    const ebRes = await emitAwsEventBridge({
      id: `eb-invoice-worker-${crypto.randomUUID()}`,
      time: new Date().toISOString(),
      source: "aws.ecs",
      region: "us-east-1",
      detail: {
        eventSource: "ecs.amazonaws.com",
        eventName: "UpdateService",
        service: SERVICE,
        requestParameters: {
          cluster: "staging-cluster",
          service: SERVICE,
          taskDefinition: "invoice-worker:2-broken",
        },
        previousState: {
          taskDefinition: "invoice-worker:1",
        },
        postRecoveryAction: {
          connectorType: "aws_eventbridge",
          actionName: "redrive_dlq",
          payload: {
            region: "us-east-1",
            sourceArn: `arn:aws:sqs:us-east-1:000000000000:${DLQ_QUEUE}`,
            destinationArn: `arn:aws:sqs:us-east-1:000000000000:${MAIN_QUEUE}`,
          },
        },
      },
    });

    const enqueued = [];
    for (let i = 1; i <= 5; i++) {
      const id = `INV-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      await enqueueInvoice(id);
      enqueued.push(id);
    }

    logEvent(
      `Shipped invoice-worker:2-broken & enqueued ${enqueued.length} real SQS invoices — waiting ~4s for DLQ alarm`
    );
    return sendJson(res, 200, {
      scenario: "sqs_dlq_ecs_rollback_then_redrive",
      activeTaskDefinition: state.activeTaskDefinition,
      enqueued,
      keelChangeEvent: ebRes,
      note: "Messages will land in invoice-jobs-dlq in ~4s and auto-fire an AWS SNS alarm to Keel.",
    });
  }

  // Chaos 2: Stateful Kafka Offset Reset hard-block demonstration
  if (req.method === "POST" && url.pathname === "/chaos/kafka-offset-reset-test") {
    const k8sRes = await emitK8sAgentEvent({
      externalId: `kafka-offset-op-${crypto.randomUUID()}`,
      service: `${SERVICE}-kafka`,
      namespace: "staging",
      kind: "stateful_op",
      summary: "Attempted Kafka consumer offset reset on invoice-audit-group",
      stateful: true,
      rollbackAction: "reset_kafka_offsets",
    });

    const ddRes = await emitDatadogAlert({
      service: `${SERVICE}-kafka`,
      title: "[P1] Redpanda Kafka consumer lag spike on invoice-events",
      priority: "p1",
    });

    logEvent("Chaos triggered: Stateful Kafka offset reset (must be HARD-BLOCKED by Keel)");
    return sendJson(res, 200, {
      scenario: "kafka_offset_reset_hard_block",
      expectedOutcome: "Hard-blocked (notify_only, never auto-executes reset_kafka_offsets)",
      k8sRes,
      ddRes,
    });
  }

  if (req.method === "POST" && url.pathname === "/chaos/enqueue") {
    const enqueued = [];
    for (let i = 1; i <= 3; i++) {
      const id = `INV-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      await enqueueInvoice(id);
      enqueued.push(id);
    }
    logEvent(`Enqueued ${enqueued.length} invoices into ElasticMQ ${MAIN_QUEUE}`);
    return sendJson(res, 200, { enqueued });
  }

  if (req.method === "POST" && url.pathname === "/chaos/reset") {
    state.alarmSentForCurrentDlq = false;
    await fetch(`${AWS_SIM_URL}/admin/ecs-deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cluster: "staging-cluster",
        service: SERVICE,
        taskDefinition: "invoice-worker:1",
      }),
    });
    state.activeTaskDefinition = "invoice-worker:1";
    logEvent("Reset invoice-worker to invoice-worker:1");
    return sendJson(res, 200, { reset: true, activeTaskDefinition: state.activeTaskDefinition });
  }

  return sendJson(res, 404, { error: "Not found" });
});

void initKafka();
void workerLoop();

server.listen(PORT, () => {
  console.log(`[invoice-worker] Demo 2 listening on :${PORT}`);
});
