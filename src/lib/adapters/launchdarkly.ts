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

const launchDarklyPayloadSchema = z
  .object({
    _id: z.string().min(1),
    date: z.union([z.number(), z.string()]).optional(),
    kind: z.string().optional(),
    title: z.string().optional(),
    titleVerb: z.string().optional(),
    description: z.string().optional(),
    member: z
      .object({
        email: z.string().optional(),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
      })
      .passthrough()
      .optional(),
    accesses: z
      .array(
        z
          .object({
            action: z.string(),
            resource: z.string(),
          })
          .passthrough()
      )
      .optional(),
    target: z
      .object({
        name: z.string().optional(),
        resources: z.array(z.string()).optional(),
        key: z.string().optional(),
        projectKey: z.string().optional(),
        environmentKey: z.string().optional(),
        service: z.string().optional(),
        tenantId: z.string().nullable().optional(),
        tags: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
    currentVersion: z.record(z.string(), z.unknown()).optional(),
    previousVersion: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

interface ParsedFlagResource {
  projectKey?: string;
  environmentKey?: string;
  flagKey?: string;
}

/**
 * Parses LaunchDarkly resource specifiers like:
 * `proj/default:env/production:flag/new-checkout-v2`
 */
function parseLdResourceString(resource: string): ParsedFlagResource {
  const result: ParsedFlagResource = {};
  const projMatch = resource.match(/proj\/([^:;]+)/);
  const envMatch = resource.match(/env\/([^:;]+)/);
  const flagMatch = resource.match(/flag\/([^:;]+)/);

  if (projMatch?.[1]) result.projectKey = projMatch[1];
  if (envMatch?.[1]) result.environmentKey = envMatch[1];
  if (flagMatch?.[1]) result.flagKey = flagMatch[1];
  return result;
}

function resolveServiceFromTags(tags: string[] | undefined): string | undefined {
  if (!tags) return undefined;
  for (const tag of tags) {
    if (tag.startsWith("service:")) {
      const value = tag.slice("service:".length).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

function parseTimestamp(date: number | string | undefined): string {
  if (typeof date === "number" && Number.isFinite(date)) {
    const ms = date < 1e12 ? date * 1000 : date;
    return new Date(ms).toISOString();
  }
  if (typeof date === "string" && date.trim().length > 0) {
    const parsed = Date.parse(date);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

export class LaunchDarklyChangeAdapter implements ChangeAdapter {
  readonly source = "launchdarkly" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const signature = headers.get("x-ld-signature");
    return verifyHmacSha256(rawBody, signature, secret);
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
        "Invalid JSON in LaunchDarkly webhook",
        error
      );
    }

    const parsed = launchDarklyPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid LaunchDarkly webhook payload structure",
        parsed.error.flatten()
      );
    }

    const payload = parsed.data;
    const firstAccess = payload.accesses?.[0];
    const resourceCandidate =
      firstAccess?.resource ?? payload.target?.resources?.[0] ?? "";
    const extracted = parseLdResourceString(resourceCandidate);

    const projectKey = payload.target?.projectKey ?? extracted.projectKey;
    const environmentKey =
      payload.target?.environmentKey ?? extracted.environmentKey;
    const flagKey = payload.target?.key ?? extracted.flagKey;

    const service =
      payload.target?.service ??
      resolveServiceFromTags(payload.target?.tags) ??
      projectKey;

    if (!service || service.trim().length === 0) {
      throw new WebhookPayloadError(
        "LaunchDarkly webhook missing service tag or projectKey"
      );
    }

    const action = firstAccess?.action ?? payload.titleVerb ?? "updateFlag";
    const isDestructiveDelete = action.toLowerCase().includes("delete");
    const hasRollbackTarget = Boolean(projectKey && environmentKey && flagKey);
    const reversible = !isDestructiveDelete && hasRollbackTarget;

    const summary =
      payload.title ??
      payload.description ??
      `LaunchDarkly ${action}${flagKey ? ` on ${flagKey}` : ""}`;

    return {
      externalId: payload._id,
      source: this.source,
      timestamp: parseTimestamp(payload.date),
      service: service.trim(),
      tenantId:
        payload.target?.tenantId && payload.target.tenantId.trim().length > 0
          ? payload.target.tenantId.trim()
          : null,
      changeType: "feature_flag",
      summary,
      diff: {
        action,
        flagKey: flagKey ?? null,
        projectKey: projectKey ?? null,
        environmentKey: environmentKey ?? null,
        actor: payload.member?.email ?? null,
        previousVersion: payload.previousVersion ?? null,
        currentVersion: payload.currentVersion ?? null,
      },
      reversible,
      stateful: false,
      rollbackAction: reversible ? "toggle_flag_off" : null,
      rollbackPayload: reversible
        ? {
            projectKey,
            environmentKey,
            flagKey,
            targetState: false,
          }
        : null,
    };
  }
}

export interface LaunchDarklyExecutorOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

const toggleFlagOffPayloadSchema = z.object({
  projectKey: z.string().min(1).optional(),
  environmentKey: z.string().min(1).optional(),
  flagKey: z.string().min(1),
});

export class LaunchDarklyRollbackExecutor implements RollbackExecutor {
  readonly connectorType = "launchdarkly" as const;
  readonly supportedActions: ActionDefinition[];

  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LaunchDarklyExecutorOptions = {}) {
    this.apiBaseUrl = (
      options.apiBaseUrl ?? "https://app.launchdarkly.com"
    ).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportedActions =
      getConnectorCatalogEntry("launchdarkly")?.supportedActions ?? [
        {
          actionName: "toggle_flag_off",
          label: "Toggle Flag Off",
          defaultStateful: false,
        },
      ];
  }

  async execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult> {
    if (actionName !== "toggle_flag_off") {
      return {
        success: false,
        message: `Unsupported LaunchDarkly rollback action: ${actionName}`,
      };
    }

    const parsedPayload = toggleFlagOffPayloadSchema.safeParse(rollbackPayload);
    if (!parsedPayload.success) {
      return {
        success: false,
        message: "Invalid LaunchDarkly rollbackPayload: missing flagKey",
      };
    }

    const apiKey =
      typeof credentials.apiKey === "string" ? credentials.apiKey.trim() : "";
    if (!apiKey) {
      return {
        success: false,
        message: "LaunchDarkly credentials missing apiKey",
      };
    }

    const projectKey =
      parsedPayload.data.projectKey ??
      (typeof credentials.projectKey === "string"
        ? credentials.projectKey.trim()
        : "");
    const environmentKey =
      parsedPayload.data.environmentKey ??
      (typeof credentials.environmentKey === "string"
        ? credentials.environmentKey.trim()
        : "");
    const flagKey = parsedPayload.data.flagKey;

    if (!projectKey || !environmentKey) {
      return {
        success: false,
        message:
          "LaunchDarkly rollback requires projectKey and environmentKey in payload or connector credentials",
      };
    }

    let effectiveBaseUrl = this.apiBaseUrl;
    const rawCredentialBaseUrl =
      typeof credentials.apiBaseUrl === "string"
        ? credentials.apiBaseUrl.trim()
        : "";
    if (rawCredentialBaseUrl) {
      try {
        const safe = validateSafeRollbackUrl(rawCredentialBaseUrl);
        effectiveBaseUrl = safe.toString().replace(/\/+$/, "");
      } catch (error) {
        return {
          success: false,
          message: `Invalid LaunchDarkly apiBaseUrl: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    const url = `${effectiveBaseUrl}/api/v2/flags/${encodeURIComponent(projectKey)}/${encodeURIComponent(flagKey)}`;

    try {
      const response = await this.fetchImpl(url, {
        method: "PATCH",
        headers: {
          Authorization: apiKey,
          "Content-Type":
            "application/json; domain-model=launchdarkly.semanticpatch",
        },
        body: JSON.stringify({
          environmentKey,
          comment: "Keel rollback: toggling feature flag off",
          instructions: [{ kind: "turnFlagOff" }],
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          success: false,
          message: `LaunchDarkly API returned ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
        };
      }

      const externalUrl = `${effectiveBaseUrl}/${encodeURIComponent(projectKey)}/${encodeURIComponent(environmentKey)}/features/${encodeURIComponent(flagKey)}`;
      return {
        success: true,
        message: `Toggled LaunchDarkly flag "${flagKey}" OFF in "${projectKey}/${environmentKey}"`,
        externalUrl,
      };
    } catch (error) {
      return {
        success: false,
        message: `LaunchDarkly API request failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
