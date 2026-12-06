import { z } from "zod";
import { verifyHmacSha256 } from "@/lib/crypto";
import { getConnectorCatalogEntry } from "./catalog";
import { WebhookPayloadError } from "./errors";
import type {
  ActionDefinition,
  ChangeAdapter,
  ChangeEvent,
  RollbackExecutionResult,
  RollbackExecutor,
} from "./types";

const argoCdWebhookSchema = z
  .object({
    id: z.string().optional(),
    appName: z.string().min(1).optional(),
    application: z
      .object({
        metadata: z
          .object({
            name: z.string().min(1),
            namespace: z.string().optional(),
            labels: z.record(z.string(), z.string()).optional(),
          })
          .passthrough()
          .optional(),
        status: z
          .object({
            sync: z
              .object({
                revision: z.string().optional(),
                status: z.string().optional(),
              })
              .passthrough()
              .optional(),
            history: z
              .array(
                z
                  .object({
                    id: z.number().int(),
                    revision: z.string(),
                    deployedAt: z.string().optional(),
                  })
                  .passthrough()
              )
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    service: z.string().optional(),
    revision: z.string().optional(),
    previousRevision: z.string().optional(),
    historyId: z.number().int().optional(),
    previousHistoryId: z.number().int().optional(),
    timestamp: z.string().optional(),
    githubRevert: z
      .object({
        owner: z.string().min(1),
        repo: z.string().min(1),
        mergeCommitSha: z.string().min(4),
        baseBranch: z.string().optional(),
        prNumber: z.number().int().optional(),
        title: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

export class ArgoCdChangeAdapter implements ChangeAdapter {
  readonly source = "argocd" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const sig =
      headers.get("x-argocd-signature") ?? headers.get("x-keel-signature");
    return verifyHmacSha256(rawBody, sig, secret);
  }

  async parseWebhook(
    rawBody: string,
    _headers: Headers
  ): Promise<Omit<ChangeEvent, "id" | "environmentId">> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch (error) {
      throw new WebhookPayloadError("Invalid JSON in ArgoCD webhook", error);
    }

    const parsed = argoCdWebhookSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid ArgoCD webhook payload",
        parsed.error.flatten()
      );
    }

    const data = parsed.data;
    const appName = data.appName ?? data.application?.metadata?.name;
    if (!appName) {
      throw new WebhookPayloadError(
        "ArgoCD webhook missing appName or application.metadata.name"
      );
    }

    const history = data.application?.status?.history ?? [];
    const sortedHistory = [...history].sort((a, b) => a.id - b.id);
    const latestHistory = sortedHistory[sortedHistory.length - 1];
    const priorHistory =
      sortedHistory.length >= 2
        ? sortedHistory[sortedHistory.length - 2]
        : undefined;

    const currentRevision =
      data.revision ??
      data.application?.status?.sync?.revision ??
      latestHistory?.revision ??
      "unknown";
    const previousRevision =
      data.previousRevision ?? priorHistory?.revision ?? null;
    const previousHistoryId = data.previousHistoryId ?? priorHistory?.id ?? null;

    const labels = data.application?.metadata?.labels;
    const service =
      data.service ??
      labels?.["keel.dev/service"] ??
      labels?.["app.kubernetes.io/part-of"] ??
      labels?.["app"] ??
      appName;

    const timestampCandidate = data.timestamp ?? latestHistory?.deployedAt;
    const timestamp =
      timestampCandidate && !Number.isNaN(Date.parse(timestampCandidate))
        ? new Date(Date.parse(timestampCandidate)).toISOString()
        : new Date().toISOString();

    const reversible = previousHistoryId !== null;
    const externalId =
      data.id ??
      `argocd:${appName}:${String(data.historyId ?? latestHistory?.id ?? currentRevision)}`;

    return {
      externalId,
      source: this.source,
      timestamp,
      service: service.trim(),
      tenantId: null,
      changeType: "deployment",
      summary: `ArgoCD synced ${appName} to ${currentRevision.slice(0, 10)}`,
      diff: {
        appName,
        revision: currentRevision,
        previousRevision,
        previousHistoryId,
        namespace: data.application?.metadata?.namespace ?? null,
        githubRevert: data.githubRevert ?? null,
      },
      reversible,
      stateful: false,
      rollbackAction: reversible ? "argocd_rollback" : null,
      rollbackPayload: reversible
        ? {
            appName,
            revisionId: previousHistoryId,
            previousRevision,
            ...(data.githubRevert ? { githubRevert: data.githubRevert } : {}),
          }
        : null,
    };
  }
}

export interface ArgoCdExecutorOptions {
  fetchImpl?: typeof fetch;
}

const argoCdRollbackPayloadSchema = z.object({
  appName: z.string().min(1),
  revisionId: z.number().int().nonnegative(),
  prune: z.boolean().optional(),
});

export class ArgoCdRollbackExecutor implements RollbackExecutor {
  readonly connectorType = "argocd" as const;
  readonly supportedActions: ActionDefinition[];

  private readonly fetchImpl: typeof fetch;

  constructor(options: ArgoCdExecutorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportedActions =
      getConnectorCatalogEntry("argocd")?.supportedActions ?? [
        {
          actionName: "argocd_rollback",
          label: "ArgoCD Rollback",
          defaultStateful: false,
        },
      ];
  }

  async execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult> {
    if (actionName !== "argocd_rollback") {
      return {
        success: false,
        message: `Unsupported ArgoCD rollback action: ${actionName}`,
      };
    }

    const parsed = argoCdRollbackPayloadSchema.safeParse(rollbackPayload);
    if (!parsed.success) {
      return {
        success: false,
        message:
          "Invalid ArgoCD rollbackPayload: appName and numeric revisionId are required",
      };
    }

    const serverUrl =
      typeof credentials.serverUrl === "string"
        ? credentials.serverUrl.trim().replace(/\/+$/, "")
        : "";
    const authToken =
      typeof credentials.authToken === "string"
        ? credentials.authToken.trim()
        : "";

    if (!serverUrl || !authToken) {
      return {
        success: false,
        message: "ArgoCD credentials require serverUrl and authToken",
      };
    }

    const { appName, revisionId, prune } = parsed.data;
    const url = `${serverUrl}/api/v1/applications/${encodeURIComponent(appName)}/rollback`;

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          id: revisionId,
          prune: prune ?? false,
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          success: false,
          message: `ArgoCD API returned ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`,
        };
      }

      return {
        success: true,
        message: `Rolled back ArgoCD application "${appName}" to history revision #${revisionId}`,
        externalUrl: `${serverUrl}/applications/${encodeURIComponent(appName)}`,
      };
    } catch (error) {
      return {
        success: false,
        message: `ArgoCD rollback request failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
