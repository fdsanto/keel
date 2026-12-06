import crypto from "node:crypto";
import { z } from "zod";
import type { AdapterRegistry } from "@/lib/adapters/registry";
import {
  CONNECTOR_TYPES,
  type ChangeEvent,
  type ConnectorType,
  type Environment,
  type Incident,
  type SymptomEvent,
} from "@/lib/adapters/types";
import { decryptJson } from "@/lib/crypto";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import {
  evaluateRemediationPolicy,
  type PolicyDecision,
} from "@/lib/engine/policy";
import {
  executeRollback,
  type ExecuteRollbackResult,
} from "@/lib/engine/rollback-runner";
import type { KeelRepository } from "@/lib/ingest/repository";
import type {
  HealthCheckOutcome,
  HealthCheckScheduler,
} from "@/lib/queue/health-check";

export const SLACK_ACTION_APPROVE_ROLLBACK = "keel_approve_rollback";
export const SLACK_ACTION_DISMISS_INCIDENT = "keel_dismiss_incident";

const SLACK_REPLAY_WINDOW_SECONDS = 300; // 5 minutes

export interface SlackActionValue {
  environmentId: string;
  incidentId: string;
  changeEventId?: string;
  actionName?: string | null;
}

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

export interface SlackNotifier {
  postIncidentCard(params: {
    environment: Environment;
    symptom: SymptomEvent;
    incident: Incident;
    topSuspect: ChangeEvent | null;
    topScore: number | null;
    topReasons: string[];
    policyDecision: PolicyDecision | null;
    rollback: ExecuteRollbackResult | null;
  }): Promise<{ threadTs: string | null }>;

  postHealthCheckUpdate(params: {
    environment: Environment;
    incident: Incident;
    service: string;
    outcome: HealthCheckOutcome;
  }): Promise<void>;
}

export function computeSlackSignature(
  rawBody: string,
  timestampSec: number | string,
  signingSecret: string
): string {
  const baseString = `v0:${timestampSec}:${rawBody}`;
  const digest = crypto
    .createHmac("sha256", signingSecret)
    .update(baseString, "utf8")
    .digest("hex");
  return `v0=${digest}`;
}

/**
 * Verifies Slack's `X-Slack-Signature` (`v0=<hmac>`) and `X-Slack-Request-Timestamp`
 * against replay attacks (>5 minutes skew) using constant-time comparison.
 */
export function verifySlackSignature(
  rawBody: string,
  headers: Headers,
  signingSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  if (!signingSecret) return false;
  const timestampHeader = headers.get("x-slack-request-timestamp");
  const signatureHeader = headers.get("x-slack-signature");
  if (!timestampHeader || !signatureHeader) return false;

  const timestamp = Number(timestampHeader);
  if (!Number.isInteger(timestamp)) return false;
  if (Math.abs(nowSec - timestamp) > SLACK_REPLAY_WINDOW_SECONDS) {
    return false;
  }

  const expected = computeSlackSignature(rawBody, timestamp, signingSecret);
  const providedBuf = Buffer.from(signatureHeader.trim(), "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function buildIncidentSlackBlocks(params: {
  environment: Environment;
  symptom: SymptomEvent;
  incident: Incident;
  topSuspect: ChangeEvent | null;
  topScore: number | null;
  topReasons: string[];
  policyDecision: PolicyDecision | null;
  rollback: ExecuteRollbackResult | null;
}): { text: string; blocks: SlackBlock[] } {
  const {
    environment,
    symptom,
    incident,
    topSuspect,
    topScore,
    topReasons,
    policyDecision,
    rollback,
  } = params;

  const sev = symptom.severity.toUpperCase();
  let headline: string;
  if (rollback?.executed && rollback.success) {
    headline = `[Keel • ${environment.name}] Auto-Heal Executed (${sev}): ${symptom.service}`;
  } else if (rollback?.executed && !rollback.success) {
    headline = `[Keel • ${environment.name}] Rollback Failed (${sev}): ${symptom.service}`;
  } else if (policyDecision?.effectiveMode === "one_click") {
    headline = `[Keel • ${environment.name}] 1-Click Approval Requested (${sev}): ${symptom.service}`;
  } else {
    headline = `[Keel • ${environment.name}] Incident Alert (${sev}): ${symptom.service}`;
  }

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: headline.slice(0, 150),
      },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Symptom:*\n${symptom.title}` },
        { type: "mrkdwn", text: `*Service:*\n\`${symptom.service}\`` },
        {
          type: "mrkdwn",
          text: `*Tenant:*\n\`${symptom.tenantId ?? "global"}\``,
        },
        {
          type: "mrkdwn",
          text: `*Mode:*\n\`${policyDecision?.effectiveMode ?? "notify_only"}\``,
        },
      ],
    },
  ];

  if (topSuspect) {
    const reasonList =
      topReasons.length > 0
        ? topReasons.map((r) => `• ${r}`).join("\n")
        : "• Matched within 60-minute correlation window";

    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Top Suspect (${topScore ?? 0}/100):* ${topSuspect.summary}\n*Source:* \`${topSuspect.source}\` • *Type:* \`${topSuspect.changeType}\` • *Action:* \`${topSuspect.rollbackAction ?? "none"}\`\n${reasonList}`,
      },
    });
  } else {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "_No change events found in the trailing 60 minutes for this environment._",
      },
    });
  }

  if (policyDecision && policyDecision.triggeredBreakers.length > 0) {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `*Guardrails:* ${policyDecision.reasons.join(" | ")}`,
        },
      ],
    });
  }

  if (rollback?.executed) {
    const revertLine =
      rollback.revertPr?.attempted && rollback.revertPr.success
        ? `\n:git-pull-request: *Async Repo Hygiene:* ${rollback.revertPr.message}${rollback.revertPr.externalUrl ? ` (<${rollback.revertPr.externalUrl}|View Revert PR>)` : ""}`
        : "";
    const statusLine = rollback.success
      ? `:white_check_mark: *Rollback Succeeded:* ${rollback.message}${revertLine}\n_5-minute post-rollback health check scheduled._`
      : `:x: *Rollback Failed:* ${rollback.message}`;
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: statusLine,
      },
    });
  }

  if (
    policyDecision?.effectiveMode === "one_click" &&
    policyDecision.allowOneClickApprove &&
    topSuspect &&
    !rollback?.executed
  ) {
    const approveValue: SlackActionValue = {
      environmentId: environment.id,
      incidentId: incident.id,
      changeEventId: topSuspect.id,
      actionName: topSuspect.rollbackAction,
    };
    const dismissValue: SlackActionValue = {
      environmentId: environment.id,
      incidentId: incident.id,
    };

    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: SLACK_ACTION_APPROVE_ROLLBACK,
          style: "danger",
          text: {
            type: "plain_text",
            text: `Approve: ${topSuspect.rollbackAction ?? "Rollback"}`,
          },
          value: JSON.stringify(approveValue),
          confirm: {
            title: { type: "plain_text", text: "Confirm Rollback" },
            text: {
              type: "mrkdwn",
              text: `Execute \`${topSuspect.rollbackAction}\` on \`${topSuspect.service}\` in *${environment.name}*?`,
            },
            confirm: { type: "plain_text", text: "Execute Rollback" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        {
          type: "button",
          action_id: SLACK_ACTION_DISMISS_INCIDENT,
          text: { type: "plain_text", text: "Dismiss" },
          value: JSON.stringify(dismissValue),
        },
      ],
    });
  }

  return { text: headline, blocks };
}

export function buildHealthCheckSlackBlocks(params: {
  environment: Environment;
  service: string;
  outcome: HealthCheckOutcome;
}): { text: string; blocks: SlackBlock[] } {
  const { environment, service, outcome } = params;
  const text = outcome.healthy
    ? `[Keel • ${environment.name}] 5-minute health check PASSED for ${service} — incident resolved.`
    : `[Keel • ${environment.name}] 5-minute health check FAILED for ${service}${outcome.cooldownTriggered ? " — automation cooldown engaged." : "."}`;

  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: outcome.healthy
            ? `:white_check_mark: *5-Minute Health Check Passed* (\`${service}\`)\n${outcome.reason}\nIncident status updated to \`resolved\`.`
            : `:warning: *5-Minute Health Check Failed* (\`${service}\`)\n${outcome.reason}${outcome.cooldownTriggered ? `\nAutomation cooldown locked for ${environment.cooldownMinutes}m.` : ""}`,
        },
      },
    ],
  };
}

export interface SlackApiNotifierOptions {
  repository: KeelRepository;
  encryptionKey?: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}

export class SlackApiNotifier implements SlackNotifier {
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;

  constructor(private readonly options: SlackApiNotifierOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://slack.com/api").replace(
      /\/+$/,
      ""
    );
  }

  private async resolveBotToken(
    environmentId: string
  ): Promise<string | null> {
    const cfg = await this.options.repository.findConnectorConfig(
      environmentId,
      "slack"
    );
    if (!cfg || !cfg.enabled) return null;
    if (
      !("ciphertext" in cfg.credentials) ||
      typeof cfg.credentials.ciphertext !== "string"
    ) {
      return null;
    }
    try {
      const creds = decryptJson(
        cfg.credentials.ciphertext,
        this.options.encryptionKey
      );
      return typeof creds.botToken === "string" && creds.botToken.trim()
        ? creds.botToken.trim()
        : null;
    } catch {
      return null;
    }
  }

  async postIncidentCard(params: {
    environment: Environment;
    symptom: SymptomEvent;
    incident: Incident;
    topSuspect: ChangeEvent | null;
    topScore: number | null;
    topReasons: string[];
    policyDecision: PolicyDecision | null;
    rollback: ExecuteRollbackResult | null;
  }): Promise<{ threadTs: string | null }> {
    const channel = params.environment.slackChannelId;
    if (!channel) return { threadTs: null };

    const botToken = await this.resolveBotToken(params.environment.id);
    if (!botToken) return { threadTs: null };

    const { text, blocks } = buildIncidentSlackBlocks(params);

    try {
      const res = await this.fetchImpl(`${this.apiBaseUrl}/chat.postMessage`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ channel, text, blocks }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { threadTs: null };
      const data = (await res.json()) as { ok?: boolean; ts?: string };
      return { threadTs: data.ok && data.ts ? data.ts : null };
    } catch {
      return { threadTs: null };
    }
  }

  async postHealthCheckUpdate(params: {
    environment: Environment;
    incident: Incident;
    service: string;
    outcome: HealthCheckOutcome;
  }): Promise<void> {
    const channel = params.environment.slackChannelId;
    if (!channel) return;

    const botToken = await this.resolveBotToken(params.environment.id);
    if (!botToken) return;

    const { text, blocks } = buildHealthCheckSlackBlocks({
      environment: params.environment,
      service: params.service,
      outcome: params.outcome,
    });

    try {
      await this.fetchImpl(`${this.apiBaseUrl}/chat.postMessage`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          channel,
          text,
          blocks,
          ...(params.incident.slackThreadTs
            ? { thread_ts: params.incident.slackThreadTs }
            : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // Never fail health-check persistence due to transient Slack errors
    }
  }
}

export async function isSlackUserInApproverGroup(
  botToken: string,
  userGroupId: string,
  slackUserId: string,
  fetchImpl: typeof fetch = fetch,
  apiBaseUrl: string = "https://slack.com/api"
): Promise<boolean> {
  if (!botToken || !userGroupId || !slackUserId) return false;
  try {
    const url = `${apiBaseUrl.replace(/\/+$/, "")}/usergroups.users.list?usergroup=${encodeURIComponent(userGroupId)}`;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${botToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean; users?: string[] };
    return Boolean(data.ok && Array.isArray(data.users) && data.users.includes(slackUserId));
  } catch {
    return false;
  }
}

const slackPayloadSchema = z.object({
  type: z.string(),
  user: z.object({
    id: z.string().min(1),
    username: z.string().optional(),
  }),
  actions: z
    .array(
      z.object({
        action_id: z.string(),
        value: z.string(),
      })
    )
    .min(1),
});

const slackActionValueSchema = z.object({
  environmentId: z.string().min(1),
  incidentId: z.string().min(1),
  changeEventId: z.string().min(1).optional(),
  actionName: z.string().nullable().optional(),
});

function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value);
}

export interface HandleSlackInteractionDeps {
  repository: KeelRepository;
  registry: AdapterRegistry;
  guardrailStore: GuardrailStore;
  healthCheckScheduler: HealthCheckScheduler;
  encryptionKey?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export interface HandleSlackInteractionResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

/**
 * Handles Slack interactive button callbacks (`POST /api/webhooks/slack`).
 * Strictly verifies the target environment's Slack signing secret, checks
 * `ActionPolicy.allowedApproverGroup` when set, and executes rollbacks through
 * the guarded `executeRollback` runner.
 */
export async function handleSlackInteraction(
  rawBody: string,
  headers: Headers,
  deps: HandleSlackInteractionDeps
): Promise<HandleSlackInteractionResult> {
  const nowMs = deps.nowMs ?? Date.now();
  const params = new URLSearchParams(rawBody);
  const rawPayload = params.get("payload");
  if (!rawPayload) {
    return {
      httpStatus: 400,
      body: { error: "Missing Slack interactive payload" },
    };
  }

  let parsedPayloadJson: unknown;
  try {
    parsedPayloadJson = JSON.parse(rawPayload);
  } catch {
    return {
      httpStatus: 400,
      body: { error: "Malformed JSON in Slack payload" },
    };
  }

  const parsedPayload = slackPayloadSchema.safeParse(parsedPayloadJson);
  if (!parsedPayload.success) {
    return {
      httpStatus: 400,
      body: { error: "Invalid Slack interactive payload structure" },
    };
  }

  const firstAction = parsedPayload.data.actions[0]!;
  let actionValueJson: unknown;
  try {
    actionValueJson = JSON.parse(firstAction.value);
  } catch {
    return {
      httpStatus: 400,
      body: { error: "Malformed Slack button action value" },
    };
  }

  const parsedValue = slackActionValueSchema.safeParse(actionValueJson);
  if (!parsedValue.success) {
    return {
      httpStatus: 400,
      body: { error: "Invalid Slack button action value" },
    };
  }

  const { environmentId, incidentId, changeEventId } = parsedValue.data;
  const slackUser = parsedPayload.data.user;

  const environment = await deps.repository.findEnvironmentById(environmentId);
  if (!environment) {
    return { httpStatus: 404, body: { error: "Environment not found" } };
  }

  const slackConfig = await deps.repository.findConnectorConfig(
    environment.id,
    "slack"
  );
  if (!slackConfig || !slackConfig.enabled) {
    return {
      httpStatus: 403,
      body: { error: "Slack connector is not enabled for this environment" },
    };
  }

  let signingSecret = "";
  let botToken = "";
  if (
    "ciphertext" in slackConfig.credentials &&
    typeof slackConfig.credentials.ciphertext === "string"
  ) {
    try {
      const creds = decryptJson(
        slackConfig.credentials.ciphertext,
        deps.encryptionKey
      );
      signingSecret =
        typeof creds.signingSecret === "string" ? creds.signingSecret : "";
      botToken = typeof creds.botToken === "string" ? creds.botToken : "";
    } catch {
      return {
        httpStatus: 500,
        body: { error: "Failed to decrypt Slack credentials" },
      };
    }
  }

  if (
    !verifySlackSignature(
      rawBody,
      headers,
      signingSecret,
      Math.floor(nowMs / 1000)
    )
  ) {
    return {
      httpStatus: 401,
      body: { error: "Invalid Slack request signature" },
    };
  }

  const incident = await deps.repository.findIncidentById(
    environment.id,
    incidentId
  );
  if (!incident) {
    return { httpStatus: 404, body: { error: "Incident not found" } };
  }

  if (firstAction.action_id === SLACK_ACTION_DISMISS_INCIDENT) {
    await deps.repository.updateIncident(environment.id, incident.id, {
      status: "dismissed",
      resolvedAt: new Date(nowMs).toISOString(),
    });
    return {
      httpStatus: 200,
      body: {
        response_type: "in_channel",
        replace_original: false,
        text: `Incident dismissed by <@${slackUser.id}>.`,
      },
    };
  }

  if (firstAction.action_id === SLACK_ACTION_APPROVE_ROLLBACK) {
    if (!changeEventId) {
      return {
        httpStatus: 400,
        body: { error: "Missing changeEventId on approve action" },
      };
    }

    const change = await deps.repository.findChangeEventById(
      environment.id,
      changeEventId
    );
    if (!change) {
      return {
        httpStatus: 404,
        body: { error: "Target ChangeEvent not found in environment" },
      };
    }

    const policy =
      change.rollbackAction && isConnectorType(change.source)
        ? await deps.repository.findActionPolicy(
            environment.id,
            change.source,
            change.rollbackAction
          )
        : null;

    if (policy?.allowedApproverGroup) {
      const authorized = await isSlackUserInApproverGroup(
        botToken,
        policy.allowedApproverGroup,
        slackUser.id,
        deps.fetchImpl
      );
      if (!authorized) {
        return {
          httpStatus: 200,
          body: {
            response_type: "ephemeral",
            replace_original: false,
            text: `Unauthorized: only members of Slack approver group \`${policy.allowedApproverGroup}\` may approve \`${change.rollbackAction ?? "rollback"}\` in ${environment.name}.`,
          },
        };
      }
    }

    const suspectEntry = incident.rankedSuspects.find(
      (s) => s.changeEventId === change.id
    );
    const decision = await evaluateRemediationPolicy(
      {
        environment,
        change,
        suspectScore: suspectEntry?.score ?? 100,
        policy,
        nowMs,
      },
      deps.guardrailStore
    );

    if (!decision.canExecuteRollback || !decision.allowOneClickApprove) {
      return {
        httpStatus: 200,
        body: {
          response_type: "ephemeral",
          replace_original: false,
          text: `Rollback blocked by policy/guardrails (${decision.effectiveMode}): ${decision.reasons.join("; ")}`,
        },
      };
    }

    const result = await executeRollback(
      {
        environment,
        incidentId: incident.id,
        change,
        modeUsed: "one_click",
        triggeredBy: `slack:${slackUser.id}`,
        nowMs,
      },
      deps
    );

    return {
      httpStatus: 200,
      body: {
        response_type: "in_channel",
        replace_original: false,
        text: result.success
          ? `:white_check_mark: Rollback approved by <@${slackUser.id}> and executed: ${result.message} (5-minute health check scheduled).`
          : `:x: Rollback approved by <@${slackUser.id}> but failed: ${result.message}`,
      },
    };
  }

  return {
    httpStatus: 400,
    body: { error: `Unsupported Slack action_id "${firstAction.action_id}"` },
  };
}
