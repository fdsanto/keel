import crypto from "node:crypto";
import http from "node:http";
import { readBody, sendJson } from "../shared/keel-client.mjs";

const PORT = Number(process.env.PORT ?? 4566);
const SQS_ENDPOINT = (process.env.SQS_ENDPOINT ?? "http://elasticmq:9324").replace(
  /\/+$/,
  ""
);

/**
 * Lightweight Local AWS Control Plane Emulator (`aws-sim`).
 * Speaks real AWS wire protocols (accepting SigV4 Authorization headers) for:
 *  - ECS UpdateService (X-Amz-Target: AmazonEC2ContainerServiceV20141113.UpdateService)
 *  - Lambda UpdateAlias (PUT /2015-03-31/functions/:fn/aliases/:alias)
 *  - SQS StartMessageMoveTask (X-Amz-Target: AmazonSQS.StartMessageMoveTask -> drains ElasticMQ DLQ!)
 *  - Stateful RDS/IAM audit log (for demonstrating Keel's hard-blocked stateful guardrails)
 */
const awsState = {
  ecsServices: {
    "staging-cluster/invoice-worker": {
      cluster: "staging-cluster",
      service: "invoice-worker",
      taskDefinition: "invoice-worker:1",
      previousTaskDefinition: "invoice-worker:1",
      updatedAt: new Date().toISOString(),
    },
    "staging-cluster/orders-api": {
      cluster: "staging-cluster",
      service: "orders-api",
      taskDefinition: "orders-api:1",
      previousTaskDefinition: "orders-api:1",
      updatedAt: new Date().toISOString(),
    },
  },
  lambdaAliases: {
    "pdf-generator:live": {
      functionName: "pdf-generator",
      aliasName: "live",
      functionVersion: "1",
      previousVersion: "1",
      updatedAt: new Date().toISOString(),
    },
  },
  rdsInstances: {
    "orders-primary-db": {
      dbInstanceIdentifier: "orders-primary-db",
      parameterGroup: "default.mysql8.0",
      status: "available",
      lastMutation: null,
    },
  },
  redriveTasks: [],
  auditLog: [],
};

function recordAudit(entry) {
  awsState.auditLog.unshift({
    id: crypto.randomUUID().slice(0, 8),
    at: new Date().toISOString(),
    ...entry,
  });
  if (awsState.auditLog.length > 50) {
    awsState.auditLog.length = 50;
  }
}

function queueNameFromArn(arn, fallback) {
  if (!arn || typeof arn !== "string") return fallback;
  const parts = arn.split(":");
  return parts[parts.length - 1] || fallback;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

async function sqsFormPost(queueName, params) {
  const form = new URLSearchParams(params);
  const res = await fetch(`${SQS_ENDPOINT}/000000000000/${queueName}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(8_000),
  });
  return res.text();
}

/**
 * Actually drains messages from ElasticMQ DLQ back into the destination queue.
 */
async function executeRealElasticMqRedrive(sourceQueue, destQueue) {
  let moved = 0;
  for (let round = 0; round < 20; round++) {
    const xml = await sqsFormPost(sourceQueue, {
      Action: "ReceiveMessage",
      MaxNumberOfMessages: "10",
      WaitTimeSeconds: "0",
      VisibilityTimeout: "10",
    });

    const messages = [
      ...xml.matchAll(
        /<Message>[\s\S]*?<ReceiptHandle>([\s\S]*?)<\/ReceiptHandle>[\s\S]*?<Body>([\s\S]*?)<\/Body>[\s\S]*?<\/Message>/g
      ),
    ];
    if (messages.length === 0) break;

    for (const match of messages) {
      const receiptHandle = decodeXmlEntities(match[1]);
      const body = decodeXmlEntities(match[2]);
      await sqsFormPost(destQueue, {
        Action: "SendMessage",
        MessageBody: body,
      });
      await sqsFormPost(sourceQueue, {
        Action: "DeleteMessage",
        ReceiptHandle: receiptHandle,
      });
      moved += 1;
    }
  }
  return moved;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 200, { ok: true });
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const amzTarget = String(req.headers["x-amz-target"] ?? "");
  const authHeader = String(req.headers["authorization"] ?? "");
  const isSigV4 = authHeader.startsWith("AWS4-HMAC-SHA256 ");

  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/state")) {
    return sendJson(res, 200, { ok: true, sqsEndpoint: SQS_ENDPOINT, ...awsState });
  }

  // Real AWS ECS UpdateService endpoint (called by Keel AwsEventBridgeRollbackExecutor)
  if (
    req.method === "POST" &&
    amzTarget === "AmazonEC2ContainerServiceV20141113.UpdateService"
  ) {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const cluster = String(body.cluster ?? "staging-cluster");
    const service = String(body.service ?? "");
    const taskDefinition = String(body.taskDefinition ?? "");
    const key = `${cluster}/${service}`;

    if (!service || !taskDefinition) {
      return sendJson(res, 400, { message: "cluster, service, and taskDefinition required" });
    }

    const existing = awsState.ecsServices[key];
    const previous = existing?.taskDefinition ?? taskDefinition;
    awsState.ecsServices[key] = {
      cluster,
      service,
      taskDefinition,
      previousTaskDefinition: previous,
      updatedAt: new Date().toISOString(),
    };
    recordAudit({
      action: "ecs:UpdateService",
      sigV4VerifiedFormat: isSigV4,
      target: key,
      from: previous,
      to: taskDefinition,
    });
    return sendJson(res, 200, {
      service: {
        clusterArn: `arn:aws:ecs:us-east-1:000000000000:cluster/${cluster}`,
        serviceName: service,
        taskDefinition,
        status: "ACTIVE",
      },
    });
  }

  // Real AWS Lambda UpdateAlias endpoint (called by Keel AwsEventBridgeRollbackExecutor)
  const lambdaAliasMatch = url.pathname.match(
    /^\/2015-03-31\/functions\/([^/]+)\/aliases\/([^/]+)$/
  );
  if (req.method === "PUT" && lambdaAliasMatch) {
    const functionName = decodeURIComponent(lambdaAliasMatch[1]);
    const aliasName = decodeURIComponent(lambdaAliasMatch[2]);
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const functionVersion = String(body.FunctionVersion ?? "");
    const key = `${functionName}:${aliasName}`;

    if (!functionVersion) {
      return sendJson(res, 400, { message: "FunctionVersion required" });
    }

    const existing = awsState.lambdaAliases[key];
    const previous = existing?.functionVersion ?? functionVersion;
    awsState.lambdaAliases[key] = {
      functionName,
      aliasName,
      functionVersion,
      previousVersion: previous,
      updatedAt: new Date().toISOString(),
    };
    recordAudit({
      action: "lambda:UpdateAlias",
      sigV4VerifiedFormat: isSigV4,
      target: key,
      from: previous,
      to: functionVersion,
    });
    return sendJson(res, 200, {
      AliasArn: `arn:aws:lambda:us-east-1:000000000000:function:${functionName}:${aliasName}`,
      Name: aliasName,
      FunctionVersion: functionVersion,
      Description: body.Description ?? "",
    });
  }

  // Real AWS SQS StartMessageMoveTask endpoint (called by Keel post-health-check redrive_dlq!)
  if (req.method === "POST" && amzTarget === "AmazonSQS.StartMessageMoveTask") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const sourceQueue = queueNameFromArn(body.SourceArn, "invoice-jobs-dlq");
    const destQueue = queueNameFromArn(
      body.DestinationArn,
      sourceQueue.replace(/-dlq$/, "")
    );
    const taskHandle = `move-${crypto.randomBytes(6).toString("hex")}`;

    let movedCount = 0;
    try {
      movedCount = await executeRealElasticMqRedrive(sourceQueue, destQueue);
    } catch (error) {
      recordAudit({
        action: "sqs:StartMessageMoveTask:error",
        sourceQueue,
        destQueue,
        error: String(error),
      });
    }

    const task = {
      taskHandle,
      sourceQueue,
      destQueue,
      movedCount,
      completedAt: new Date().toISOString(),
    };
    awsState.redriveTasks.unshift(task);
    recordAudit({
      action: "sqs:StartMessageMoveTask",
      sigV4VerifiedFormat: isSigV4,
      sourceQueue,
      destQueue,
      movedCount,
      taskHandle,
    });
    return sendJson(res, 200, { TaskHandle: taskHandle, MovedCount: movedCount });
  }

  // Internal Demo Admin endpoints (for Chaos UIs to deploy broken versions / reset)
  if (req.method === "POST" && url.pathname === "/admin/ecs-deploy") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const cluster = String(body.cluster ?? "staging-cluster");
    const service = String(body.service ?? "orders-api");
    const taskDefinition = String(body.taskDefinition ?? `${service}:2-broken`);
    const key = `${cluster}/${service}`;
    const prev = awsState.ecsServices[key]?.taskDefinition ?? `${service}:1`;
    awsState.ecsServices[key] = {
      cluster,
      service,
      taskDefinition,
      previousTaskDefinition: prev,
      updatedAt: new Date().toISOString(),
    };
    recordAudit({ action: "admin:ecs-deploy", target: key, from: prev, to: taskDefinition });
    return sendJson(res, 200, awsState.ecsServices[key]);
  }

  if (req.method === "POST" && url.pathname === "/admin/lambda-deploy") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const functionName = String(body.functionName ?? "pdf-generator");
    const aliasName = String(body.aliasName ?? "live");
    const functionVersion = String(body.functionVersion ?? "2");
    const key = `${functionName}:${aliasName}`;
    const prev = awsState.lambdaAliases[key]?.functionVersion ?? "1";
    awsState.lambdaAliases[key] = {
      functionName,
      aliasName,
      functionVersion,
      previousVersion: prev,
      updatedAt: new Date().toISOString(),
    };
    recordAudit({
      action: "admin:lambda-deploy",
      target: key,
      from: prev,
      to: functionVersion,
    });
    return sendJson(res, 200, awsState.lambdaAliases[key]);
  }

  if (req.method === "POST" && url.pathname === "/admin/rds-mutate") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const id = String(body.dbInstanceIdentifier ?? "orders-primary-db");
    const parameterGroup = String(body.parameterGroup ?? "broken-strict-sql-mode");
    awsState.rdsInstances[id] = {
      dbInstanceIdentifier: id,
      parameterGroup,
      status: "degraded",
      lastMutation: new Date().toISOString(),
    };
    recordAudit({ action: "rds:ModifyDBInstance", target: id, parameterGroup });
    return sendJson(res, 200, awsState.rdsInstances[id]);
  }

  if (req.method === "POST" && url.pathname === "/admin/reset") {
    awsState.ecsServices["staging-cluster/invoice-worker"].taskDefinition =
      "invoice-worker:1";
    awsState.ecsServices["staging-cluster/orders-api"].taskDefinition =
      "orders-api:1";
    awsState.lambdaAliases["pdf-generator:live"].functionVersion = "1";
    awsState.rdsInstances["orders-primary-db"] = {
      dbInstanceIdentifier: "orders-primary-db",
      parameterGroup: "default.mysql8.0",
      status: "available",
      lastMutation: null,
    };
    recordAudit({ action: "admin:reset" });
    return sendJson(res, 200, { reset: true, ...awsState });
  }

  return sendJson(res, 404, { error: `Unknown aws-sim route: ${req.method} ${url.pathname}` });
});

server.listen(PORT, () => {
  console.log(`[aws-sim] Local AWS control-plane emulator listening on :${PORT} (SQS -> ${SQS_ENDPOINT})`);
});
