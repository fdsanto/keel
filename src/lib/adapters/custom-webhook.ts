import { z } from "zod";
import { computeHmacSha256Hex, verifyHmacSha256 } from "@/lib/crypto";
import { getConnectorCatalogEntry } from "./catalog";
import { WebhookPayloadError } from "./errors";
import {
  CHANGE_TYPES,
  type ActionDefinition,
  type ChangeAdapter,
  type ChangeEvent,
  type RollbackExecutionResult,
  type RollbackExecutor,
} from "./types";

const customWebhookPayloadSchema = z.object({
  externalId: z.string().min(1, "externalId is required for idempotency"),
  service: z.string().min(1, "service is required"),
  timestamp: z.string().optional(),
  tenantId: z.string().min(1).nullable().optional(),
  changeType: z.enum(CHANGE_TYPES).optional(),
  summary: z.string().min(1, "summary is required"),
  diff: z.record(z.string(), z.unknown()).optional(),
  reversible: z.boolean().optional(),
  stateful: z.boolean().optional(),
  rollbackAction: z.string().min(1).nullable().optional(),
  rollbackPayload: z.record(z.string(), z.unknown()).nullable().optional(),
});

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "[fd00:ec2::254]",
  "fd00:ec2::254",
]);

const LOCAL_DEV_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Guards outbound rollback webhooks:
 * - Allows `https://` for standard endpoints (blocking cloud metadata IPs).
 * - Allows `http://` ONLY for `localhost` / `127.0.0.1` / `[::1]` (local sandbox).
 * - Rejects non-HTTP schemes and cloud metadata hosts.
 */
export function validateSafeRollbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid rollbackWebhookUrl: "${rawUrl}"`);
  }

  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(
      `Blocked rollbackWebhookUrl host "${host}" (cloud metadata endpoint is forbidden)`
    );
  }

  if (parsed.protocol === "https:") {
    return parsed;
  }

  if (parsed.protocol === "http:" && LOCAL_DEV_HOSTS.has(host)) {
    return parsed;
  }

  throw new Error(
    `Blocked rollbackWebhookUrl "${rawUrl}": only https:// (or local http://localhost / http://127.0.0.1) is permitted`
  );
}

export class CustomWebhookChangeAdapter implements ChangeAdapter {
  readonly source = "custom_webhook" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const signature = headers.get("x-keel-signature");
    return verifyHmacSha256(rawBody, signature, secret, { requirePrefix: true });
  }

  async parseWebhook(
    rawBody: string,
    _headers: Headers
  ): Promise<Omit<ChangeEvent, "id" | "environmentId">> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch (error) {
      throw new WebhookPayloadError("Invalid JSON in Custom Webhook", error);
    }

    const parsed = customWebhookPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid Custom Webhook payload",
        parsed.error.flatten()
      );
    }

    const data = parsed.data;
    const timestamp =
      data.timestamp && !Number.isNaN(Date.parse(data.timestamp))
        ? new Date(Date.parse(data.timestamp)).toISOString()
        : new Date().toISOString();

    const reversible = data.reversible ?? false;
    const rollbackAction =
      data.rollbackAction !== undefined
        ? data.rollbackAction
        : reversible
          ? "revert_tenant_setting"
          : null;

    return {
      externalId: data.externalId.trim(),
      source: this.source,
      timestamp,
      service: data.service.trim(),
      tenantId: data.tenantId ? data.tenantId.trim() : null,
      changeType: data.changeType ?? "tenant_setting",
      summary: data.summary.trim(),
      diff: data.diff ?? {},
      reversible,
      stateful: data.stateful ?? false,
      rollbackAction,
      rollbackPayload: data.rollbackPayload ?? null,
    };
  }
}

export interface CustomWebhookExecutorOptions {
  fetchImpl?: typeof fetch;
}

const revertTenantSettingPayloadSchema = z
  .object({
    rollbackWebhookUrl: z.string().min(1),
    body: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export class CustomWebhookRollbackExecutor implements RollbackExecutor {
  readonly connectorType = "custom_webhook" as const;
  readonly supportedActions: ActionDefinition[];

  private readonly fetchImpl: typeof fetch;

  constructor(options: CustomWebhookExecutorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportedActions =
      getConnectorCatalogEntry("custom_webhook")?.supportedActions ?? [
        {
          actionName: "revert_tenant_setting",
          label: "Revert Tenant Setting",
          defaultStateful: false,
        },
      ];
  }

  async execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult> {
    if (actionName !== "revert_tenant_setting") {
      return {
        success: false,
        message: `Unsupported Custom Webhook rollback action: ${actionName}`,
      };
    }

    const parsedPayload =
      revertTenantSettingPayloadSchema.safeParse(rollbackPayload);
    if (!parsedPayload.success) {
      return {
        success: false,
        message:
          "Invalid Custom Webhook rollbackPayload: rollbackWebhookUrl is required",
      };
    }

    let safeUrl: URL;
    try {
      safeUrl = validateSafeRollbackUrl(parsedPayload.data.rollbackWebhookUrl);
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    const { rollbackWebhookUrl: _ignoredUrl, body, ...rest } =
      parsedPayload.data;
    const outboundBody = JSON.stringify(body ?? rest);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Keel-Action": actionName,
    };

    const outboundSecret =
      typeof credentials.outboundSigningSecret === "string"
        ? credentials.outboundSigningSecret.trim()
        : "";
    if (outboundSecret) {
      headers["X-Keel-Signature"] =
        `sha256=${computeHmacSha256Hex(outboundBody, outboundSecret)}`;
    }

    try {
      const response = await this.fetchImpl(safeUrl.toString(), {
        method: "POST",
        headers,
        body: outboundBody,
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          success: false,
          message: `Rollback webhook returned ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
        };
      }

      return {
        success: true,
        message: `POSTed revert_tenant_setting rollback to ${safeUrl.origin}${safeUrl.pathname}`,
        externalUrl: safeUrl.toString(),
      };
    } catch (error) {
      return {
        success: false,
        message: `Rollback webhook request failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
