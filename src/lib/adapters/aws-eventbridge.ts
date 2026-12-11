import crypto from "node:crypto";
import { z } from "zod";
import { verifyHmacSha256 } from "@/lib/crypto";
import { getConnectorCatalogEntry } from "./catalog";
import { validateSafeRollbackUrl } from "./custom-webhook";
import { WebhookPayloadError } from "./errors";
import type {
  ActionDefinition,
  ChangeAdapter,
  ChangeEvent,
  RollbackExecutionResult,
  RollbackExecutor,
} from "./types";

const eventBridgePayloadSchema = z
  .object({
    id: z.string().min(1),
    time: z.string().optional(),
    source: z.string().min(1),
    region: z.string().optional(),
    "detail-type": z.string().optional(),
    detail: z
      .object({
        eventSource: z.string().optional(),
        eventName: z.string().min(1),
        service: z.string().optional(),
        requestParameters: z.record(z.string(), z.unknown()).optional(),
        responseElements: z.record(z.string(), z.unknown()).optional(),
        previousState: z.record(z.string(), z.unknown()).optional(),
        postRecoveryAction: z
          .object({
            connectorType: z.string().min(1),
            actionName: z.string().min(1),
            payload: z.record(z.string(), z.unknown()),
          })
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const STATEFUL_EVENT_SOURCES = new Set([
  "rds.amazonaws.com",
  "dynamodb.amazonaws.com",
  "iam.amazonaws.com",
]);

export class AwsEventBridgeChangeAdapter implements ChangeAdapter {
  readonly source = "aws_eventbridge" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const sig = headers.get("x-keel-signature");
    return verifyHmacSha256(rawBody, sig, secret, { requirePrefix: true });
  }

  async parseWebhook(
    rawBody: string,
    _headers: Headers
  ): Promise<Omit<ChangeEvent, "id" | "environmentId">> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch (error) {
      throw new WebhookPayloadError(
        "Invalid JSON in AWS EventBridge webhook",
        error
      );
    }

    const parsed = eventBridgePayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid AWS EventBridge payload",
        parsed.error.flatten()
      );
    }

    const { id, time, region, detail } = parsed.data;
    const eventSource = (detail.eventSource ?? parsed.data.source).toLowerCase();
    const eventName = detail.eventName;
    const req = detail.requestParameters ?? {};
    const prev = detail.previousState ?? {};

    const timestamp =
      time && !Number.isNaN(Date.parse(time))
        ? new Date(Date.parse(time)).toISOString()
        : new Date().toISOString();

    // Stateful cloud infrastructure (RDS / DynamoDB / IAM) -> hard-blocked observe-only
    if (STATEFUL_EVENT_SOURCES.has(eventSource)) {
      const resourceName =
        detail.service ??
        (typeof req.dBInstanceIdentifier === "string"
          ? req.dBInstanceIdentifier
          : undefined) ??
        (typeof req.tableName === "string" ? req.tableName : undefined) ??
        (typeof req.roleName === "string" ? req.roleName : undefined) ??
        eventSource;

      return {
        externalId: id,
        source: this.source,
        timestamp,
        service: resourceName,
        tenantId: null,
        changeType: "infra",
        summary: `AWS ${eventSource} ${eventName} on ${resourceName}`,
        diff: { eventSource, eventName, region: region ?? null, req },
        reversible: false,
        stateful: true,
        rollbackAction: "modify_stateful_infra",
        rollbackPayload: null,
      };
    }

    // AWS Lambda Alias / Code update
    if (
      eventSource.includes("lambda") &&
      (eventName.startsWith("UpdateAlias") ||
        eventName.startsWith("UpdateFunctionCode"))
    ) {
      const functionName =
        typeof req.functionName === "string"
          ? req.functionName
          : (detail.service ?? "lambda");
      const aliasName =
        typeof req.name === "string"
          ? req.name
          : typeof prev.aliasName === "string"
            ? prev.aliasName
            : "live";
      const previousVersion =
        typeof prev.functionVersion === "string" ? prev.functionVersion : null;
      const reversible = Boolean(previousVersion);

      return {
        externalId: id,
        source: this.source,
        timestamp,
        service: detail.service ?? functionName,
        tenantId: null,
        changeType: "deployment",
        summary: `AWS Lambda ${eventName} on ${functionName}:${aliasName}`,
        diff: {
          functionName,
          aliasName,
          newVersion: req.functionVersion ?? null,
          previousVersion,
          region: region ?? null,
        },
        reversible,
        stateful: false,
        rollbackAction: reversible ? "revert_lambda_alias" : null,
        rollbackPayload: reversible
          ? {
              region: region ?? undefined,
              functionName,
              aliasName,
              previousVersion,
              ...(detail.postRecoveryAction
                ? { postRecoveryAction: detail.postRecoveryAction }
                : {}),
            }
          : null,
      };
    }

    // AWS ECS Service Task Definition update
    if (eventSource.includes("ecs") && eventName === "UpdateService") {
      const cluster =
        typeof req.cluster === "string" ? req.cluster : "default";
      const serviceName =
        typeof req.service === "string"
          ? req.service
          : (detail.service ?? "ecs-service");
      const previousTaskDefinition =
        typeof prev.taskDefinition === "string" ? prev.taskDefinition : null;
      const reversible = Boolean(previousTaskDefinition);

      return {
        externalId: id,
        source: this.source,
        timestamp,
        service: detail.service ?? serviceName,
        tenantId: null,
        changeType: "deployment",
        summary: `AWS ECS UpdateService on ${cluster}/${serviceName}`,
        diff: {
          cluster,
          serviceName,
          newTaskDefinition: req.taskDefinition ?? null,
          previousTaskDefinition,
          region: region ?? null,
        },
        reversible,
        stateful: false,
        rollbackAction: reversible ? "revert_ecs_task" : null,
        rollbackPayload: reversible
          ? {
              region: region ?? undefined,
              cluster,
              service: serviceName,
              previousTaskDefinition,
              ...(detail.postRecoveryAction
                ? { postRecoveryAction: detail.postRecoveryAction }
                : {}),
            }
          : null,
      };
    }

    // Generic non-reversible CloudTrail infra event
    return {
      externalId: id,
      source: this.source,
      timestamp,
      service: detail.service ?? eventSource,
      tenantId: null,
      changeType: "infra",
      summary: `AWS ${eventSource} ${eventName}`,
      diff: { eventSource, eventName, region: region ?? null, req },
      reversible: false,
      stateful: false,
      rollbackAction: null,
      rollbackPayload: null,
    };
  }
}

function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * Minimal zero-dependency AWS SigV4 signer for Lambda, ECS, and SQS API calls.
 */
export function signAwsSigV4Request(params: {
  method: string;
  url: URL;
  service: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  body: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now
    .toISOString()
    .replace(/[:-]|\.\d{3}/g, ""); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);

  const canonicalHeadersObj: Record<string, string> = {
    host: params.url.host,
    "x-amz-date": amzDate,
  };
  for (const [k, v] of Object.entries(params.extraHeaders ?? {})) {
    canonicalHeadersObj[k.toLowerCase()] = v.trim();
  }

  const sortedKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = sortedKeys
    .map((k) => `${k}:${canonicalHeadersObj[k]}\n`)
    .join("");
  const signedHeaders = sortedKeys.join(";");

  const payloadHash = sha256Hex(params.body);
  const canonicalRequest = [
    params.method.toUpperCase(),
    params.url.pathname || "/",
    params.url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, params.region);
  const kService = hmac(kRegion, params.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  return {
    ...(params.extraHeaders ?? {}),
    "X-Amz-Date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export interface AwsEventBridgeExecutorOptions {
  fetchImpl?: typeof fetch;
}

const revertLambdaSchema = z.object({
  region: z.string().min(1).optional(),
  functionName: z.string().min(1),
  aliasName: z.string().min(1),
  previousVersion: z.string().min(1),
});

const revertEcsSchema = z.object({
  region: z.string().min(1).optional(),
  cluster: z.string().min(1),
  service: z.string().min(1),
  previousTaskDefinition: z.string().min(1),
});

const redriveDlqSchema = z.object({
  region: z.string().min(1).optional(),
  sourceArn: z.string().min(1),
  destinationArn: z.string().min(1).optional(),
  maxNumberOfMessagesPerSecond: z.number().int().positive().optional(),
});

export class AwsEventBridgeRollbackExecutor implements RollbackExecutor {
  readonly connectorType = "aws_eventbridge" as const;
  readonly supportedActions: ActionDefinition[];

  private readonly fetchImpl: typeof fetch;

  constructor(options: AwsEventBridgeExecutorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportedActions =
      getConnectorCatalogEntry("aws_eventbridge")?.supportedActions ?? [];
  }

  async execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult> {
    if (actionName === "modify_stateful_infra") {
      return {
        success: false,
        message:
          "Hard-blocked: stateful AWS infrastructure mutations (RDS/DynamoDB/IAM) cannot be executed by Keel",
      };
    }

    const accessKeyId =
      typeof credentials.accessKeyId === "string"
        ? credentials.accessKeyId.trim()
        : "";
    const secretAccessKey =
      typeof credentials.secretAccessKey === "string"
        ? credentials.secretAccessKey.trim()
        : "";
    const defaultRegion =
      typeof credentials.region === "string" ? credentials.region.trim() : "";
    const rawEndpointUrl =
      typeof credentials.endpointUrl === "string"
        ? credentials.endpointUrl.trim()
        : "";

    let customEndpointBase: string | null = null;
    if (rawEndpointUrl) {
      try {
        const safe = validateSafeRollbackUrl(rawEndpointUrl);
        customEndpointBase = safe.toString().replace(/\/+$/, "");
      } catch (error) {
        return {
          success: false,
          message: `Invalid AWS endpointUrl: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    if (!accessKeyId || !secretAccessKey) {
      return {
        success: false,
        message:
          "AWS EventBridge credentials require accessKeyId and secretAccessKey",
      };
    }

    if (actionName === "revert_lambda_alias") {
      const parsed = revertLambdaSchema.safeParse(rollbackPayload);
      if (!parsed.success) {
        return {
          success: false,
          message:
            "Invalid revert_lambda_alias payload: functionName, aliasName, previousVersion required",
        };
      }
      const region = parsed.data.region ?? defaultRegion;
      if (!region) {
        return { success: false, message: "AWS region is required" };
      }
      const url = new URL(
        customEndpointBase
          ? `${customEndpointBase}/2015-03-31/functions/${encodeURIComponent(parsed.data.functionName)}/aliases/${encodeURIComponent(parsed.data.aliasName)}`
          : `https://lambda.${region}.amazonaws.com/2015-03-31/functions/${encodeURIComponent(parsed.data.functionName)}/aliases/${encodeURIComponent(parsed.data.aliasName)}`
      );
      const body = JSON.stringify({
        FunctionVersion: parsed.data.previousVersion,
        Description: "Keel rollback: reverted Lambda alias",
      });
      const headers = signAwsSigV4Request({
        method: "PUT",
        url,
        service: "lambda",
        region,
        accessKeyId,
        secretAccessKey,
        body,
        extraHeaders: { "Content-Type": "application/json" },
      });

      try {
        const res = await this.fetchImpl(url.toString(), {
          method: "PUT",
          headers,
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          return {
            success: false,
            message: `AWS Lambda UpdateAlias failed (${res.status})`,
          };
        }
        return {
          success: true,
          message: `Reverted Lambda alias ${parsed.data.functionName}:${parsed.data.aliasName} -> v${parsed.data.previousVersion}`,
        };
      } catch (error) {
        return {
          success: false,
          message: `AWS Lambda rollback failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    if (actionName === "revert_ecs_task") {
      const parsed = revertEcsSchema.safeParse(rollbackPayload);
      if (!parsed.success) {
        return {
          success: false,
          message:
            "Invalid revert_ecs_task payload: cluster, service, previousTaskDefinition required",
        };
      }
      const region = parsed.data.region ?? defaultRegion;
      if (!region) {
        return { success: false, message: "AWS region is required" };
      }
      const url = new URL(
        customEndpointBase ? `${customEndpointBase}/` : `https://ecs.${region}.amazonaws.com/`
      );
      const body = JSON.stringify({
        cluster: parsed.data.cluster,
        service: parsed.data.service,
        taskDefinition: parsed.data.previousTaskDefinition,
      });
      const headers = signAwsSigV4Request({
        method: "POST",
        url,
        service: "ecs",
        region,
        accessKeyId,
        secretAccessKey,
        body,
        extraHeaders: {
          "Content-Type": "application/x-amz-json-1.1",
          "X-Amz-Target": "AmazonEC2ContainerServiceV20141113.UpdateService",
        },
      });

      try {
        const res = await this.fetchImpl(url.toString(), {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          return {
            success: false,
            message: `AWS ECS UpdateService failed (${res.status})`,
          };
        }
        return {
          success: true,
          message: `Reverted ECS service ${parsed.data.cluster}/${parsed.data.service} -> ${parsed.data.previousTaskDefinition}`,
        };
      } catch (error) {
        return {
          success: false,
          message: `AWS ECS rollback failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    if (actionName === "redrive_dlq") {
      const parsed = redriveDlqSchema.safeParse(rollbackPayload);
      if (!parsed.success) {
        return {
          success: false,
          message: "Invalid redrive_dlq payload: sourceArn is required",
        };
      }
      const region = parsed.data.region ?? defaultRegion;
      if (!region) {
        return { success: false, message: "AWS region is required" };
      }
      const url = new URL(
        customEndpointBase ? `${customEndpointBase}/` : `https://sqs.${region}.amazonaws.com/`
      );
      const body = JSON.stringify({
        SourceArn: parsed.data.sourceArn,
        ...(parsed.data.destinationArn
          ? { DestinationArn: parsed.data.destinationArn }
          : {}),
        ...(parsed.data.maxNumberOfMessagesPerSecond
          ? {
              MaxNumberOfMessagesPerSecond:
                parsed.data.maxNumberOfMessagesPerSecond,
            }
          : {}),
      });
      const headers = signAwsSigV4Request({
        method: "POST",
        url,
        service: "sqs",
        region,
        accessKeyId,
        secretAccessKey,
        body,
        extraHeaders: {
          "Content-Type": "application/x-amz-json-1.0",
          "X-Amz-Target": "AmazonSQS.StartMessageMoveTask",
        },
      });

      try {
        const res = await this.fetchImpl(url.toString(), {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          return {
            success: false,
            message: `AWS SQS StartMessageMoveTask failed (${res.status})`,
          };
        }
        const data = (await res.json().catch(() => ({}))) as {
          TaskHandle?: string;
        };
        return {
          success: true,
          message: `Started SQS DLQ redrive (StartMessageMoveTask) from ${parsed.data.sourceArn}${data.TaskHandle ? ` [handle: ${data.TaskHandle.slice(0, 16)}]` : ""}`,
        };
      } catch (error) {
        return {
          success: false,
          message: `AWS SQS redrive_dlq failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    return {
      success: false,
      message: `Unsupported AWS EventBridge action: ${actionName}`,
    };
  }
}
