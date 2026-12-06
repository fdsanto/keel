import { z } from "zod";
import { verifyHmacSha256 } from "@/lib/crypto";
import { WebhookPayloadError } from "./errors";
import type { Severity, SymptomAdapter, SymptomEvent } from "./types";

const snsEnvelopeSchema = z
  .object({
    Type: z.string().optional(),
    MessageId: z.string().min(1),
    TopicArn: z.string().optional(),
    Subject: z.string().optional(),
    Timestamp: z.string().optional(),
    Message: z.union([z.string(), z.record(z.string(), z.unknown())]),
  })
  .passthrough();

const cloudWatchAlarmSchema = z
  .object({
    AlarmName: z.string().min(1),
    AlarmDescription: z.string().nullable().optional(),
    NewStateValue: z.string().optional(),
    NewStateReason: z.string().optional(),
    StateChangeTime: z.string().optional(),
    Region: z.string().optional(),
    Severity: z.string().optional(),
    Service: z.string().optional(),
    TenantId: z.string().nullable().optional(),
    Trigger: z
      .object({
        MetricName: z.string().optional(),
        Namespace: z.string().optional(),
        Dimensions: z
          .array(
            z.object({
              name: z.string(),
              value: z.string(),
            })
          )
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function extractDimension(
  dimensions: Array<{ name: string; value: string }> | undefined,
  candidates: string[]
): string | undefined {
  if (!dimensions) return undefined;
  for (const candidate of candidates) {
    const match = dimensions.find(
      (d) => d.name.toLowerCase() === candidate.toLowerCase()
    );
    if (match?.value.trim()) return match.value.trim();
  }
  return undefined;
}

function mapCloudWatchSeverity(
  explicitSeverity: string | undefined,
  stateValue: string | undefined,
  alarmName: string,
  namespace: string | undefined
): Severity {
  const s = (explicitSeverity ?? "").toLowerCase();
  if (s === "p0" || s === "critical") return "p0";
  if (s === "p1" || s === "high") return "p1";
  if (s === "p2" || s === "low") return "p2";

  if ((stateValue ?? "").toUpperCase() === "ALARM") {
    const lower = alarmName.toLowerCase();
    if (
      lower.includes("p0") ||
      lower.includes("critical") ||
      lower.includes("dlq") ||
      namespace === "AWS/SQS" ||
      namespace === "AWS/Lambda" ||
      namespace === "AWS/ECS"
    ) {
      return "p0";
    }
    return "p1";
  }
  return "p2";
}

export class AwsSnsSymptomAdapter implements SymptomAdapter {
  readonly source = "aws_sns" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const sig =
      headers.get("x-keel-signature") ?? headers.get("x-sns-keel-signature");
    return verifyHmacSha256(rawBody, sig, secret);
  }

  async parseWebhook(
    rawBody: string,
    _headers: Headers
  ): Promise<Omit<SymptomEvent, "id" | "environmentId">> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch (error) {
      throw new WebhookPayloadError("Invalid JSON in AWS SNS webhook", error);
    }

    const envelope = snsEnvelopeSchema.safeParse(rawJson);
    if (!envelope.success) {
      throw new WebhookPayloadError(
        "Invalid AWS SNS envelope structure",
        envelope.error.flatten()
      );
    }

    let alarmJson: unknown;
    if (typeof envelope.data.Message === "string") {
      try {
        alarmJson = JSON.parse(envelope.data.Message);
      } catch {
        alarmJson = {
          AlarmName: envelope.data.Subject ?? "SNS Notification",
          NewStateValue: "ALARM",
          NewStateReason: envelope.data.Message,
        };
      }
    } else {
      alarmJson = envelope.data.Message;
    }

    const parsedAlarm = cloudWatchAlarmSchema.safeParse(alarmJson);
    if (!parsedAlarm.success) {
      throw new WebhookPayloadError(
        "Invalid CloudWatch Alarm JSON inside SNS Message",
        parsedAlarm.error.flatten()
      );
    }

    const alarm = parsedAlarm.data;
    const dims = alarm.Trigger?.Dimensions;
    const service =
      alarm.Service ??
      extractDimension(dims, [
        "Service",
        "ServiceName",
        "FunctionName",
        "QueueName",
        "ClusterName",
        "DBInstanceIdentifier",
      ]) ??
      alarm.AlarmName;

    const tenantId =
      alarm.TenantId ??
      extractDimension(dims, ["TenantId", "Tenant", "CustomerId"]) ??
      null;

    const timestampCandidate =
      alarm.StateChangeTime ?? envelope.data.Timestamp;
    const parsedTime = timestampCandidate
      ? Date.parse(timestampCandidate)
      : Number.NaN;
    const timestamp = Number.isNaN(parsedTime)
      ? new Date().toISOString()
      : new Date(parsedTime).toISOString();

    const severity = mapCloudWatchSeverity(
      alarm.Severity,
      alarm.NewStateValue,
      alarm.AlarmName,
      alarm.Trigger?.Namespace
    );

    const title = alarm.NewStateReason
      ? `${alarm.AlarmName}: ${alarm.NewStateReason}`
      : alarm.AlarmName;

    return {
      externalId: envelope.data.MessageId,
      source: this.source,
      timestamp,
      severity,
      service: service.trim(),
      tenantId: tenantId?.trim() || null,
      title: title.slice(0, 300),
      errorRate: null,
      rawUrl: null,
      metadata: {
        topicArn: envelope.data.TopicArn ?? null,
        alarmName: alarm.AlarmName,
        newStateValue: alarm.NewStateValue ?? null,
        namespace: alarm.Trigger?.Namespace ?? null,
        metricName: alarm.Trigger?.MetricName ?? null,
        region: alarm.Region ?? null,
      },
    };
  }
}
