import crypto from "node:crypto";

const SQS_ENDPOINT = (process.env.SQS_ENDPOINT ?? "http://elasticmq:9324").replace(/\/+$/, "");
const CHECKOUT_API_URL = (process.env.CHECKOUT_API_URL ?? "http://checkout-api:4000").replace(/\/+$/, "");
const KEEL_BASE_URL = (process.env.KEEL_BASE_URL ?? "http://host.docker.internal:3000").replace(/\/+$/, "");
const KEEL_ENV_SLUG = process.env.KEEL_ENV_SLUG ?? "staging";
const SNS_SECRET = process.env.KEEL_SNS_WEBHOOK_SECRET ?? "whsec_sandbox_sns";

function signHex(rawBody, secret) {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

async function emitDlqAlarm(approximateDlqCount) {
  const envelope = {
    Type: "Notification",
    MessageId: `sandbox-dlq-${crypto.randomUUID()}`,
    TopicArn: "arn:aws:sns:us-east-1:000000000000:keel-sandbox-alarms",
    Timestamp: new Date().toISOString(),
    Message: JSON.stringify({
      AlarmName: "checkout-orders-dlq-growth",
      NewStateValue: "ALARM",
      NewStateReason: `DLQ depth reached ${approximateDlqCount} messages`,
      Trigger: {
        Namespace: "AWS/SQS",
        MetricName: "ApproximateNumberOfMessagesVisible",
        Dimensions: [{ name: "QueueName", value: "checkout" }],
      },
    }),
  };

  const rawBody = JSON.stringify(envelope);
  await fetch(`${KEEL_BASE_URL}/api/webhooks/${KEEL_ENV_SLUG}/aws_sns`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Keel-Signature": `sha256=${signHex(rawBody, SNS_SECRET)}`,
    },
    body: rawBody,
  }).catch(() => {});
}

async function pollLoop() {
  console.log(`[keel-sandbox-worker] Polling ${SQS_ENDPOINT} -> ${CHECKOUT_API_URL}`);
  while (true) {
    try {
      const res = await fetch(
        `${SQS_ENDPOINT}/000000000000/checkout-orders-dlq?Action=GetQueueAttributes&AttributeName.1=ApproximateNumberOfMessages`
      );
      const xml = await res.text();
      const match = xml.match(
        /<Name>ApproximateNumberOfMessages<\/Name>\s*<Value>(\d+)<\/Value>/
      );
      const depth = match ? Number(match[1]) : 0;
      if (depth > 0) {
        console.log(`[keel-sandbox-worker] Detected ${depth} messages in DLQ — alerting Keel`);
        await emitDlqAlarm(depth);
      }
    } catch {
      // ElasticMQ still starting up
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

void pollLoop();
