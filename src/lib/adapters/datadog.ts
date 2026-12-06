import { z } from "zod";
import { verifyHmacSha256 } from "@/lib/crypto";
import { WebhookPayloadError } from "./errors";
import type { Severity, SymptomAdapter, SymptomEvent } from "./types";

const datadogPayloadSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    alert_id: z.union([z.string(), z.number()]).optional(),
    title: z.string().min(1),
    body: z.string().optional(),
    alert_transition: z.string().optional(),
    alert_status: z.string().optional(),
    priority: z.string().optional(),
    date: z.union([z.number(), z.string()]).optional(),
    link: z.string().optional(),
    snapshot: z.string().optional(),
    service: z.string().optional(),
    tenant_id: z.string().optional(),
    error_rate: z.number().optional(),
    tags: z.union([z.array(z.string()), z.string()]).optional(),
    event_type: z.string().optional(),
  })
  .passthrough();

function parseDatadogTags(
  raw: string[] | string | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw) return result;
  const list = Array.isArray(raw)
    ? raw
    : raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

  for (const entry of list) {
    const colonIdx = entry.indexOf(":");
    if (colonIdx > 0) {
      const k = entry.slice(0, colonIdx).trim().toLowerCase();
      const v = entry.slice(colonIdx + 1).trim();
      if (v) result[k] = v;
    }
  }
  return result;
}

function mapDatadogSeverity(
  priority: string | undefined,
  transition: string | undefined,
  status: string | undefined
): Severity {
  const p = (priority ?? "").toLowerCase();
  const t = (transition ?? status ?? "").toLowerCase();
  if (p === "p1" || p === "p0" || p === "critical" || t.includes("alert")) {
    return p === "p1" || p === "p0" || p === "critical" ? "p0" : "p1";
  }
  if (t.includes("warn")) return "p1";
  return "p2";
}

function parseTimestamp(value: number | string | undefined): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

export class DatadogSymptomAdapter implements SymptomAdapter {
  readonly source = "datadog" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const sig =
      headers.get("x-datadog-signature") ?? headers.get("x-keel-signature");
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
      throw new WebhookPayloadError("Invalid JSON in Datadog webhook", error);
    }

    const parsed = datadogPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid Datadog monitor webhook payload",
        parsed.error.flatten()
      );
    }

    const data = parsed.data;
    const tags = parseDatadogTags(data.tags);
    const service =
      data.service ??
      tags["service"] ??
      tags["app"] ??
      tags["consumer_group"] ??
      tags["cluster_name"];

    if (!service || !service.trim()) {
      throw new WebhookPayloadError(
        "Datadog webhook missing service tag or service field"
      );
    }

    const externalId =
      data.id !== undefined
        ? String(data.id)
        : data.alert_id !== undefined
          ? `dd-alert:${String(data.alert_id)}:${String(data.date ?? data.alert_transition ?? "triggered")}`
          : undefined;

    if (!externalId) {
      throw new WebhookPayloadError(
        "Datadog webhook missing id or alert_id for idempotency"
      );
    }

    const tenantId =
      data.tenant_id ??
      tags["tenant_id"] ??
      tags["tenant"] ??
      tags["customer_id"] ??
      null;

    const severity = mapDatadogSeverity(
      data.priority,
      data.alert_transition,
      data.alert_status
    );

    return {
      externalId,
      source: this.source,
      timestamp: parseTimestamp(data.date),
      severity,
      service: service.trim(),
      tenantId: tenantId?.trim() || null,
      title: data.title.trim(),
      errorRate: typeof data.error_rate === "number" ? data.error_rate : null,
      rawUrl: data.link ?? data.snapshot ?? null,
      metadata: {
        alertId: data.alert_id ?? null,
        alertTransition: data.alert_transition ?? null,
        alertStatus: data.alert_status ?? null,
        eventType: data.event_type ?? null,
        tags,
      },
    };
  }
}
