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

const githubPrPayloadSchema = z
  .object({
    action: z.string(),
    pull_request: z
      .object({
        number: z.number().int(),
        title: z.string(),
        merged: z.boolean().optional(),
        merged_at: z.string().nullable().optional(),
        merge_commit_sha: z.string().nullable().optional(),
        html_url: z.string().optional(),
        base: z.object({ ref: z.string() }).passthrough().optional(),
        head: z.object({ ref: z.string(), sha: z.string().optional() }).passthrough().optional(),
        user: z.object({ login: z.string() }).passthrough().optional(),
        labels: z.array(z.object({ name: z.string() }).passthrough()).optional(),
      })
      .passthrough(),
    repository: z
      .object({
        name: z.string(),
        full_name: z.string(),
        owner: z.object({ login: z.string() }).passthrough().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const githubDeploymentPayloadSchema = z
  .object({
    deployment: z
      .object({
        id: z.union([z.number(), z.string()]),
        sha: z.string(),
        ref: z.string().optional(),
        environment: z.string().optional(),
        description: z.string().nullable().optional(),
        created_at: z.string().optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      })
      .passthrough(),
    deployment_status: z
      .object({
        id: z.union([z.number(), z.string()]).optional(),
        state: z.string(),
        created_at: z.string().optional(),
        description: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
    repository: z
      .object({
        name: z.string(),
        full_name: z.string(),
        owner: z.object({ login: z.string() }).passthrough().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const githubPushPayloadSchema = z
  .object({
    ref: z.string(),
    after: z.string().min(1),
    before: z.string().optional(),
    head_commit: z
      .object({
        id: z.string(),
        message: z.string(),
        timestamp: z.string().optional(),
        url: z.string().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    repository: z
      .object({
        name: z.string(),
        full_name: z.string(),
        owner: z
          .object({ login: z.string().optional(), name: z.string().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

function resolveServiceFromLabels(
  labels: Array<{ name: string }> | undefined
): string | undefined {
  if (!labels) return undefined;
  for (const label of labels) {
    if (label.name.toLowerCase().startsWith("service:")) {
      const value = label.name.slice("service:".length).trim();
      if (value) return value;
    }
  }
  return undefined;
}

function splitFullName(fullName: string): { owner: string; repo: string } {
  const [owner = "", repo = ""] = fullName.split("/");
  return { owner, repo };
}

export class GitHubChangeAdapter implements ChangeAdapter {
  readonly source = "github" as const;

  verifySignature(rawBody: string, headers: Headers, secret: string): boolean {
    const signature = headers.get("x-hub-signature-256");
    return verifyHmacSha256(rawBody, signature, secret, { requirePrefix: true });
  }

  async parseWebhook(
    rawBody: string,
    headers: Headers
  ): Promise<Omit<ChangeEvent, "id" | "environmentId">> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch (error) {
      throw new WebhookPayloadError("Invalid JSON in GitHub webhook", error);
    }

    const deliveryId = headers.get("x-github-delivery");
    const eventHint = (headers.get("x-github-event") ?? "").toLowerCase();

    // 1. Merged Pull Request
    const prResult = githubPrPayloadSchema.safeParse(rawJson);
    if (prResult.success) {
      const { pull_request: pr, repository } = prResult.data;
      const { owner: splitOwner, repo: splitRepo } = splitFullName(
        repository.full_name
      );
      const owner = repository.owner?.login ?? splitOwner;
      const repo = repository.name || splitRepo;
      const service = resolveServiceFromLabels(pr.labels) ?? repo;
      const merged = Boolean(pr.merged);
      const sha = pr.merge_commit_sha ?? pr.head?.sha ?? null;
      const reversible = merged && Boolean(sha);

      return {
        externalId: deliveryId ?? `gh-pr:${repository.full_name}#${pr.number}:${sha ?? prResult.data.action}`,
        source: this.source,
        timestamp:
          pr.merged_at && !Number.isNaN(Date.parse(pr.merged_at))
            ? new Date(Date.parse(pr.merged_at)).toISOString()
            : new Date().toISOString(),
        service,
        tenantId: null,
        changeType: "code_merge",
        summary: `Merged PR #${pr.number}: ${pr.title}`,
        diff: {
          prNumber: pr.number,
          title: pr.title,
          mergeCommitSha: sha,
          baseBranch: pr.base?.ref ?? "main",
          author: pr.user?.login ?? null,
          htmlUrl: pr.html_url ?? null,
        },
        reversible,
        stateful: false,
        rollbackAction: reversible ? "create_revert_pr" : null,
        rollbackPayload: reversible
          ? {
              owner,
              repo,
              prNumber: pr.number,
              mergeCommitSha: sha,
              baseBranch: pr.base?.ref ?? "main",
              title: pr.title,
            }
          : null,
      };
    }

    // 2. Deployment / Deployment Status
    const deployResult = githubDeploymentPayloadSchema.safeParse(rawJson);
    if (deployResult.success) {
      const { deployment, deployment_status: status, repository } =
        deployResult.data;
      const { owner: splitOwner, repo: splitRepo } = splitFullName(
        repository.full_name
      );
      const owner = repository.owner?.login ?? splitOwner;
      const repo = repository.name || splitRepo;
      const payloadService =
        typeof deployment.payload?.service === "string"
          ? deployment.payload.service
          : undefined;
      const service = payloadService ?? repo;
      const ts = status?.created_at ?? deployment.created_at;

      return {
        externalId:
          deliveryId ??
          `gh-deploy:${String(deployment.id)}:${String(status?.id ?? status?.state ?? "created")}`,
        source: this.source,
        timestamp:
          ts && !Number.isNaN(Date.parse(ts))
            ? new Date(Date.parse(ts)).toISOString()
            : new Date().toISOString(),
        service,
        tenantId: null,
        changeType: "deployment",
        summary:
          status?.description ??
          deployment.description ??
          `GitHub deployment of ${repo}@${deployment.sha.slice(0, 7)}`,
        diff: {
          deploymentId: deployment.id,
          sha: deployment.sha,
          ref: deployment.ref ?? null,
          environment: deployment.environment ?? null,
          state: status?.state ?? "created",
        },
        reversible: true,
        stateful: false,
        rollbackAction: "create_revert_pr",
        rollbackPayload: {
          owner,
          repo,
          mergeCommitSha: deployment.sha,
          baseBranch: deployment.ref ?? "main",
          title: `deployment ${deployment.sha.slice(0, 7)}`,
        },
      };
    }

    // 3. Push event
    const pushResult = githubPushPayloadSchema.safeParse(rawJson);
    if (pushResult.success || eventHint === "push") {
      if (!pushResult.success) {
        throw new WebhookPayloadError(
          "Invalid GitHub push webhook payload",
          pushResult.error.flatten()
        );
      }
      const { ref, after, head_commit: headCommit, repository } =
        pushResult.data;
      const { owner: splitOwner, repo: splitRepo } = splitFullName(
        repository.full_name
      );
      const owner =
        repository.owner?.login ?? repository.owner?.name ?? splitOwner;
      const repo = repository.name || splitRepo;
      const baseBranch = ref.replace(/^refs\/heads\//, "");

      return {
        externalId: deliveryId ?? `gh-push:${repository.full_name}:${after}`,
        source: this.source,
        timestamp:
          headCommit?.timestamp &&
          !Number.isNaN(Date.parse(headCommit.timestamp))
            ? new Date(Date.parse(headCommit.timestamp)).toISOString()
            : new Date().toISOString(),
        service: repo,
        tenantId: null,
        changeType: "code_merge",
        summary: headCommit?.message
          ? `Push to ${baseBranch}: ${headCommit.message.split("\n")[0]}`
          : `Push ${after.slice(0, 7)} to ${baseBranch}`,
        diff: {
          ref,
          after,
          commitUrl: headCommit?.url ?? null,
        },
        reversible: true,
        stateful: false,
        rollbackAction: "create_revert_pr",
        rollbackPayload: {
          owner,
          repo,
          mergeCommitSha: after,
          baseBranch,
          title: headCommit?.message?.split("\n")[0] ?? after.slice(0, 7),
        },
      };
    }

    throw new WebhookPayloadError(
      `Unsupported GitHub webhook event "${eventHint || "unknown"}"`
    );
  }
}

export interface GitHubExecutorOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

const createRevertPrPayloadSchema = z.object({
  owner: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  mergeCommitSha: z.string().min(4),
  baseBranch: z.string().min(1).optional(),
  prNumber: z.number().int().optional(),
  title: z.string().optional(),
});

/**
 * Async Repo Hygiene executor: creates a revert branch from the merge commit's
 * first parent tree and opens a GitHub Revert PR.
 */
export class GitHubRollbackExecutor implements RollbackExecutor {
  readonly connectorType = "github" as const;
  readonly supportedActions: ActionDefinition[];

  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubExecutorOptions = {}) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(
      /\/+$/,
      ""
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportedActions =
      getConnectorCatalogEntry("github")?.supportedActions ?? [
        {
          actionName: "create_revert_pr",
          label: "Create Revert PR",
          defaultStateful: false,
        },
      ];
  }

  async execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<RollbackExecutionResult> {
    if (actionName !== "create_revert_pr") {
      return {
        success: false,
        message: `Unsupported GitHub rollback action: ${actionName}`,
      };
    }

    const parsed = createRevertPrPayloadSchema.safeParse(rollbackPayload);
    if (!parsed.success) {
      return {
        success: false,
        message: "Invalid GitHub rollbackPayload: mergeCommitSha is required",
      };
    }

    const token =
      typeof credentials.token === "string" ? credentials.token.trim() : "";
    const owner =
      parsed.data.owner ??
      (typeof credentials.owner === "string" ? credentials.owner.trim() : "");
    const repo =
      parsed.data.repo ??
      (typeof credentials.repo === "string" ? credentials.repo.trim() : "");

    if (!token || !owner || !repo) {
      return {
        success: false,
        message: "GitHub credentials require token, owner, and repo",
      };
    }

    const baseBranch = parsed.data.baseBranch ?? "main";
    const sha = parsed.data.mergeCommitSha;
    const shortSha = sha.slice(0, 7);
    const branchName = `keel/revert-${shortSha}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    try {
      // 1. Fetch the offending commit to inspect its first parent (pre-merge state)
      const commitRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(sha)}`,
        { method: "GET", headers, signal: AbortSignal.timeout(15_000) }
      );
      if (!commitRes.ok) {
        return {
          success: false,
          message: `GitHub API failed to read commit ${shortSha} (${commitRes.status})`,
        };
      }
      const commitData = (await commitRes.json()) as {
        parents?: Array<{ sha: string }>;
      };
      const parentSha = commitData.parents?.[0]?.sha;
      if (!parentSha) {
        return {
          success: false,
          message: `Commit ${shortSha} has no parent commit to revert to`,
        };
      }

      // 2. Fetch parent commit tree & base branch head ref
      const [parentCommitRes, baseRefRes] = await Promise.all([
        this.fetchImpl(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(parentSha)}`,
          { method: "GET", headers, signal: AbortSignal.timeout(15_000) }
        ),
        this.fetchImpl(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
          { method: "GET", headers, signal: AbortSignal.timeout(15_000) }
        ),
      ]);

      if (!parentCommitRes.ok || !baseRefRes.ok) {
        return {
          success: false,
          message: `GitHub API failed to resolve parent tree or base ref "${baseBranch}"`,
        };
      }

      const parentCommit = (await parentCommitRes.json()) as {
        tree?: { sha: string };
      };
      const baseRef = (await baseRefRes.json()) as {
        object?: { sha: string };
      };
      const treeSha = parentCommit.tree?.sha;
      const headSha = baseRef.object?.sha;
      if (!treeSha || !headSha) {
        return {
          success: false,
          message: "GitHub API returned incomplete tree/head SHAs",
        };
      }

      // 3. Create revert commit pointing to pre-merge tree on top of baseBranch head
      const newCommitRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            message: `Revert "${parsed.data.title ?? shortSha}"\n\nAutomated Keel repo hygiene revert of ${sha}.`,
            tree: treeSha,
            parents: [headSha],
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!newCommitRes.ok) {
        return {
          success: false,
          message: `GitHub API failed to create revert commit (${newCommitRes.status})`,
        };
      }
      const newCommit = (await newCommitRes.json()) as { sha: string };

      // 4. Create revert branch ref
      const refRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            ref: `refs/heads/${branchName}`,
            sha: newCommit.sha,
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!refRes.ok && refRes.status !== 422) {
        return {
          success: false,
          message: `GitHub API failed to create branch ${branchName} (${refRes.status})`,
        };
      }

      // 5. Open Revert Pull Request
      const prTitle = parsed.data.prNumber
        ? `Revert #${parsed.data.prNumber}: ${parsed.data.title ?? shortSha}`
        : `Revert ${shortSha}: ${parsed.data.title ?? "rollback"}`;

      const prRes = await this.fetchImpl(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: prTitle,
            head: branchName,
            base: baseBranch,
            body: `Automated async repo hygiene Revert PR opened by **Keel** after rolling back \`${shortSha}\`.`,
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!prRes.ok) {
        const text = await prRes.text().catch(() => "");
        return {
          success: false,
          message: `GitHub API failed to open Revert PR (${prRes.status})${text ? `: ${text.slice(0, 160)}` : ""}`,
        };
      }

      const pr = (await prRes.json()) as { number?: number; html_url?: string };
      return {
        success: true,
        message: `Opened GitHub Revert PR #${pr.number ?? "?"} (${branchName} -> ${baseBranch})`,
        externalUrl: pr.html_url,
      };
    } catch (error) {
      return {
        success: false,
        message: `GitHub Revert PR failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
