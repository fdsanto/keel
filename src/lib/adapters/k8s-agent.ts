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

const k8sAgentPayloadSchema = z.object({
  externalId: z.string().min(1),
  timestamp: z.string().optional(),
  service: z.string().min(1),
  namespace: z.string().min(1).default("default"),
  deployment: z.string().min(1).optional(),
  kind: z
    .enum(["deployment_rollout", "stateful_op", "kafka_consumer_deploy"])
    .default("deployment_rollout"),
  summary: z.string().min(1),
  revision: z.union([z.string(), z.number()]).optional(),
  previousRevision: z.union([z.string(), z.number()]).optional(),
  previousImage: z.string().optional(),
  currentImage: z.string().optional(),
  containerName: z.string().optional(),
  stateful: z.boolean().optional(),
  rollbackAction: z.string().nullable().optional(),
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
});

const HARD_BLOCKED_STATEFUL_ACTIONS = new Set([
  "reset_kafka_offsets",
  "flush_redis_db",
]);

export class K8sAgentChangeAdapter implements ChangeAdapter {
  readonly source = "k8s_agent" as const;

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
      throw new WebhookPayloadError("Invalid JSON in K8s Agent webhook", error);
    }

    const parsed = k8sAgentPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new WebhookPayloadError(
        "Invalid K8s Agent webhook payload",
        parsed.error.flatten()
      );
    }

    const data = parsed.data;
    const isStatefulOp =
      data.kind === "stateful_op" ||
      Boolean(data.stateful) ||
      (data.rollbackAction !== undefined &&
        data.rollbackAction !== null &&
        HARD_BLOCKED_STATEFUL_ACTIONS.has(data.rollbackAction));

    const timestamp =
      data.timestamp && !Number.isNaN(Date.parse(data.timestamp))
        ? new Date(Date.parse(data.timestamp)).toISOString()
        : new Date().toISOString();

    const deployment = data.deployment ?? data.service;
    const canRolloutUndo =
      !isStatefulOp && Boolean(deployment && (data.previousImage || data.previousRevision !== undefined));

    return {
      externalId: data.externalId,
      source: this.source,
      timestamp,
      service: data.service.trim(),
      tenantId: null,
      changeType: isStatefulOp ? "infra" : "deployment",
      summary: data.summary,
      diff: {
        namespace: data.namespace,
        deployment,
        revision: data.revision ?? null,
        previousRevision: data.previousRevision ?? null,
        currentImage: data.currentImage ?? null,
        previousImage: data.previousImage ?? null,
        githubRevert: data.githubRevert ?? null,
      },
      reversible: canRolloutUndo,
      stateful: isStatefulOp,
      rollbackAction: isStatefulOp
        ? (data.rollbackAction ?? null)
        : canRolloutUndo
          ? "rollout_undo"
          : null,
      rollbackPayload: canRolloutUndo
        ? {
            namespace: data.namespace,
            deployment,
            containerName: data.containerName ?? deployment,
            previousImage: data.previousImage,
            previousRevision: data.previousRevision,
            ...(data.githubRevert ? { githubRevert: data.githubRevert } : {}),
          }
        : null,
    };
  }
}

export interface K8sAgentExecutorOptions {
  fetchImpl?: typeof fetch;
}

const rolloutUndoPayloadSchema = z.object({
  namespace: z.string().min(1).default("default"),
  deployment: z.string().min(1),
  containerName: z.string().min(1).optional(),
  previousImage: z.string().min(1).optional(),
  previousRevision: z.union([z.string(), z.number()]).optional(),
});

export class K8sAgentRollbackExecutor implements RollbackExecutor {
  readonly connectorType = "k8s_agent" as const;
  readonly supportedActions: ActionDefinition[];

  private readonly fetchImpl: typeof fetch;

  constructor(options: K8sAgentExecutorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportedActions =
      getConnectorCatalogEntry("k8s_agent")?.supportedActions ?? [
        {
          actionName: "rollout_undo",
          label: "K8s Rollout Undo",
          defaultStateful: false,
        },
      ];
  }

  async execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult> {
    // Defense-in-depth hard block for stateful Kafka/Redis actions (Rule 2)
    if (HARD_BLOCKED_STATEFUL_ACTIONS.has(actionName)) {
      return {
        success: false,
        message: `Hard-blocked: stateful action "${actionName}" is permanently prohibited from rollback execution`,
      };
    }

    if (actionName !== "rollout_undo") {
      return {
        success: false,
        message: `Unsupported Kubernetes Agent action: ${actionName}`,
      };
    }

    const parsed = rolloutUndoPayloadSchema.safeParse(rollbackPayload);
    if (!parsed.success) {
      return {
        success: false,
        message: "Invalid K8s rollout_undo payload: deployment is required",
      };
    }

    const clusterEndpoint =
      typeof credentials.clusterEndpoint === "string"
        ? credentials.clusterEndpoint.trim().replace(/\/+$/, "")
        : "";
    const bearerToken =
      typeof credentials.bearerToken === "string"
        ? credentials.bearerToken.trim()
        : "";

    if (!clusterEndpoint || !bearerToken) {
      return {
        success: false,
        message:
          "Kubernetes Agent credentials require clusterEndpoint and bearerToken",
      };
    }

    const { namespace, deployment, containerName, previousImage, previousRevision } =
      parsed.data;

    const url = `${clusterEndpoint}/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(deployment)}`;

    // Strategic Merge Patch reverting container image (when provided) and annotating rollback revision
    const patchBody: Record<string, unknown> = {
      metadata: {
        annotations: {
          "keel.dev/rolled-back-at": new Date().toISOString(),
          ...(previousRevision !== undefined
            ? { "keel.dev/target-revision": String(previousRevision) }
            : {}),
        },
      },
      ...(previousImage
        ? {
            spec: {
              template: {
                spec: {
                  containers: [
                    {
                      name: containerName ?? deployment,
                      image: previousImage,
                    },
                  ],
                },
              },
            },
          }
        : {}),
    };

    try {
      const response = await this.fetchImpl(url, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          "Content-Type": "application/strategic-merge-patch+json",
        },
        body: JSON.stringify(patchBody),
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          success: false,
          message: `Kubernetes API returned ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`,
        };
      }

      return {
        success: true,
        message: `Executed rollout_undo on deployment ${namespace}/${deployment}${previousImage ? ` -> ${previousImage}` : ""}`,
      };
    } catch (error) {
      return {
        success: false,
        message: `Kubernetes rollout_undo request failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
