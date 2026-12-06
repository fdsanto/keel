import { z } from "zod";
import { verifyHmacSha256 } from "@/lib/crypto";
import { WebhookPayloadError } from "./errors";
import type { Severity, SymptomAdapter, SymptomEvent } from "./types";

const sentryTagTupleSchema = z.tuple([z.string(), z.unknown()]);
const sentryTagsSchema = z.union([
  z.array(sentryTagTupleSchema),
  z.record(z.string(), z.unknown()),
]);

const sentryPayloadSchema = z
  .object({
    action: z.string().optional(),
    data: z
      .object({
        event: z
          .object({
            event_id: z.string().optional(),
            id: z.string().optional(),
            title: z.string().optional(),
            message: z.string().optional(),
            level: z.string().optional(),
            datetime: z.string().optional(),
            timestamp: z.union([z.number(), z.string()]).optional(),
            project: z.union([z.string(), z.number()]).optional(),
            project_slug: z.string().optional(),
            web_url: z.string().optional(),
            culprit: z.string().optional(),
            environment: z.string().optional(),
            tags: sentryTagsSchema.optional(),
            contexts: z.record(z.string(), z.unknown()).optional(),
            extra: z.record(z.string(), z.unknown()).optional(),
          })
          .passthrough()
          .optional(),
        issue: z
          .object({
            id: z.union([z.string(), z.number()]).optional(),
            title: z.string().optional(),
            level: z.string().optional(),
            priority: z.string().optional(),
            lastSeen: z.string().optional(),
            permalink: z.string().optional(),
            culprit: z.string().optional(),
            project: z
              .object({
                slug: z.string().optional(),
                name: z.string().optional(),
              })
              .passthrough()
              .optional(),
            metadata: z.record(z.string(), z.unknown()).optional(),
          })
          .passthrough()
          .optional(),
        metric_alert: z
          .object({
            id: z.union([z.string(), z.number()]).optional(),
            title: z.string().optional(),
            date_started: z.string().optional(),
            projects: z.array(z.string()).optional(),
            error_rate: z.number().optional(),
            alert_rule: z
              .object({
                name: z.string().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        triggered_rule: z.string().optional(),
        web_url: z.string().optional(),
        description_title: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

function extractTagsMap(
  tags: z.infer<typeof sentryTagsSchema> | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!tags) return result;
  if (Array.isArray(tags)) {
    for (const [k, v] of tags) {
      if (v !== null && v !== undefined) {
        result[k.toLowerCase()] = String(v);
      }
    }
    return result;
  }
  for (const [k, v] of Object.entries(tags)) {
    if (v !== null && v !== undefined) {
      result[k.toLowerCase()] = String(v);
    }
  }
  return result;
}

function mapSentrySeverity(
  level: string | undefined,
  action: string | undefined,
  priority: string | undefined
): Severity {
  const normalized = (level ?? priority ?? action ?? "").toLowerCase();
  if (
    normalized === "fatal" ||
    normalized === "critical" ||
    normalized === "p0"
  ) {
    return "p0";
  }
  if (
    normalized === "error" ||
    normalized === "high" ||
    normalized === "warning" ||
    normalized === "p1"
  ) {
    return "p1";
  }
  return "p2";
}

function parseTimestamp(
  candidate: string | number | null | undefined
): string {
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    // Sentry timestamps can be Unix seconds (1e9) or milliseconds (1e12).
    const ms = candidate < 1e12 ? candidate * 1000 : candidate;
    return new Date(ms).toISOString();
  }
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    if (/^\d+(\.\d+)?$/.test(candidate.trim())) {
      const num = Number(candidate.trim());
      const ms = num < 1e12 ? num * 1000 : num;
      return new Date(ms).toISOString();
    }
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

export class SentrySymptomAdapter implements SymptomAdapter {
  readonly source = "sentry" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const signature = headers.get("sentry-hook-signature");
    return verifyHmacSha256(rawBody, signature, secret);
  }

  async parseWebhook(
    rawBody: string,
    headers: Headers
  ): Promise<Omit<SymptomEvent, "id" | "environmentId">> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch (error) {
      throw new WebhookPayloadError("Invalid JSON in Sentry webhook", error);
    }

    const parsed = sentryPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid Sentry webhook payload structure",
        parsed.error.flatten()
      );
    }

    const { action, data } = parsed.data;
    const event = data.event;
    const issue = data.issue;
    const metric = data.metric_alert;
    const tags = extractTagsMap(event?.tags);

    const externalId =
      event?.event_id ??
      event?.id ??
      (metric?.id !== undefined
        ? `metric:${String(metric.id)}:${metric.date_started ?? action ?? "triggered"}`
        : undefined) ??
      (issue?.id !== undefined
        ? `issue:${String(issue.id)}:${issue.lastSeen ?? action ?? "event"}`
        : undefined) ??
      headers.get("request-id") ??
      undefined;

    if (!externalId) {
      throw new WebhookPayloadError(
        "Sentry webhook missing event_id, issue.id, metric_alert.id, or request-id"
      );
    }

    const service =
      tags["service"] ??
      issue?.project?.slug ??
      event?.project_slug ??
      metric?.projects?.[0] ??
      (typeof event?.project === "string" ? event.project : undefined);

    if (!service || service.trim().length === 0) {
      throw new WebhookPayloadError(
        "Sentry webhook missing service tag or project slug"
      );
    }

    const tenantContext =
      event?.contexts &&
      typeof event.contexts["tenant"] === "object" &&
      event.contexts["tenant"] !== null
        ? (event.contexts["tenant"] as Record<string, unknown>)["id"]
        : undefined;

    const tenantId =
      tags["tenant_id"] ??
      tags["tenantid"] ??
      tags["tenant"] ??
      tags["customer_id"] ??
      (typeof tenantContext === "string" ? tenantContext : null);

    const severity = mapSentrySeverity(
      event?.level ?? issue?.level,
      action,
      issue?.priority
    );

    const timestamp = parseTimestamp(
      event?.datetime ??
        event?.timestamp ??
        issue?.lastSeen ??
        metric?.date_started ??
        headers.get("sentry-hook-timestamp")
    );

    const title =
      event?.title ??
      event?.message ??
      issue?.title ??
      metric?.title ??
      metric?.alert_rule?.name ??
      data.description_title ??
      "Sentry alert";

    const extraErrorRate =
      typeof event?.extra?.["error_rate"] === "number"
        ? event.extra["error_rate"]
        : null;
    const errorRate =
      typeof metric?.error_rate === "number"
        ? metric.error_rate
        : extraErrorRate;

    const rawUrl = event?.web_url ?? issue?.permalink ?? data.web_url ?? null;

    return {
      externalId,
      source: this.source,
      timestamp,
      severity,
      service: service.trim(),
      tenantId: tenantId && tenantId.trim().length > 0 ? tenantId.trim() : null,
      title,
      errorRate,
      rawUrl,
      metadata: {
        resource: headers.get("sentry-hook-resource") ?? null,
        action: action ?? null,
        level: event?.level ?? issue?.level ?? null,
        culprit: event?.culprit ?? issue?.culprit ?? null,
        triggeredRule: data.triggered_rule ?? null,
      },
    };
  }
}
