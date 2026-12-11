import { Queue } from "bullmq";
import type { AdapterRegistry } from "@/lib/adapters/registry";
import type { SlackNotifier } from "@/lib/adapters/slack";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import {
  maybeExecutePostRecoveryAction,
  type AsyncRepoHygieneResult,
  type PostRecoveryActionSpec,
} from "@/lib/engine/two-speed";
import type { KeelRepository } from "@/lib/ingest/repository";
import { createRedisConnection } from "./redis";

export const HEALTH_CHECK_QUEUE_NAME = "keel-post-rollback-health-check";
export const DEFAULT_HEALTH_CHECK_DELAY_MS = 5 * 60_000;

/**
 * Resolves the post-rollback health-check delay.
 * Defaults to 5 minutes (300,000 ms); supports `KEEL_HEALTH_CHECK_DELAY_MS`
 * (minimum 1,000 ms) for faster local demo verification.
 */
export function getDefaultHealthCheckDelayMs(): number {
  const raw = process.env.KEEL_HEALTH_CHECK_DELAY_MS;
  if (!raw) return DEFAULT_HEALTH_CHECK_DELAY_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return DEFAULT_HEALTH_CHECK_DELAY_MS;
  }
  return Math.floor(parsed);
}

export interface PostRollbackHealthCheckJob {
  environmentId: string;
  incidentId: string;
  rollbackExecutionId: string;
  service: string;
  rollbackCompletedAt: string; // ISO-8601
  postRecoveryAction?: PostRecoveryActionSpec;
}

export interface HealthCheckScheduler {
  schedule(
    job: PostRollbackHealthCheckJob,
    delayMs?: number
  ): Promise<{ jobId: string }>;
}

export interface HealthProbe {
  check(
    job: PostRollbackHealthCheckJob
  ): Promise<{ healthy: boolean; reason: string }>;
}

export interface HealthCheckOutcome {
  healthy: boolean;
  cooldownTriggered: boolean;
  reason: string;
  postRecoveryResult?: AsyncRepoHygieneResult | null;
}

export class BullMqHealthCheckScheduler implements HealthCheckScheduler {
  private queue: Queue<PostRollbackHealthCheckJob> | null = null;

  constructor(private readonly redisUrl?: string) {}

  private getQueue(): Queue<PostRollbackHealthCheckJob> {
    if (!this.queue) {
      this.queue = new Queue<PostRollbackHealthCheckJob>(
        HEALTH_CHECK_QUEUE_NAME,
        {
          connection: createRedisConnection(this.redisUrl),
        }
      );
    }
    return this.queue;
  }

  async schedule(
    job: PostRollbackHealthCheckJob,
    delayMs: number = DEFAULT_HEALTH_CHECK_DELAY_MS
  ): Promise<{ jobId: string }> {
    const jobId = `healthcheck-${job.rollbackExecutionId}`;
    await this.getQueue().add("verify-post-rollback", job, {
      jobId,
      delay: Math.max(0, delayMs),
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 5_000,
      },
      removeOnComplete: 500,
      removeOnFail: 1_000,
    });
    return { jobId };
  }

  async close(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}

export class InMemoryHealthCheckScheduler implements HealthCheckScheduler {
  readonly scheduled: Array<{
    jobId: string;
    job: PostRollbackHealthCheckJob;
    delayMs: number;
  }> = [];

  async schedule(
    job: PostRollbackHealthCheckJob,
    delayMs: number = DEFAULT_HEALTH_CHECK_DELAY_MS
  ): Promise<{ jobId: string }> {
    const jobId = `healthcheck-${job.rollbackExecutionId}`;
    if (!this.scheduled.some((item) => item.jobId === jobId)) {
      this.scheduled.push({ jobId, job, delayMs });
    }
    return { jobId };
  }
}

export interface RunHealthCheckDeps {
  repository: KeelRepository;
  guardrailStore: GuardrailStore;
  registry?: AdapterRegistry;
  slackNotifier?: SlackNotifier;
  encryptionKey?: string;
  probe?: HealthProbe;
  nowMs?: number;
}

/**
 * Executes the 5-minute post-rollback health verification:
 * - Healthy: marks rollback healthCheckStatus = 'passed' and resolves the incident.
 * - Unhealthy: marks rollback healthCheckStatus = 'failed' and engages the service
 *   cooldown lock in Redis when `Environment.cooldownOnHealthCheckFailure` is enabled.
 */
export async function runPostRollbackHealthCheck(
  job: PostRollbackHealthCheckJob,
  deps: RunHealthCheckDeps
): Promise<HealthCheckOutcome> {
  const nowMs = deps.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const environment = await deps.repository.findEnvironmentById(
    job.environmentId
  );
  if (!environment) {
    throw new Error(
      `Health check aborted: environment ${job.environmentId} not found`
    );
  }

  const execution = await deps.repository.findRollbackExecutionById(
    job.environmentId,
    job.rollbackExecutionId
  );
  if (!execution) {
    throw new Error(
      `Health check aborted: rollback execution ${job.rollbackExecutionId} not found in environment ${job.environmentId}`
    );
  }

  const hasRecurrentSymptom = await deps.repository.hasNewSevereSymptomSince(
    job.environmentId,
    job.service,
    job.rollbackCompletedAt
  );

  let healthy = !hasRecurrentSymptom;
  let reason = hasRecurrentSymptom
    ? `New P0/P1 symptom observed for "${job.service}" after rollback`
    : `No new P0/P1 symptoms observed for "${job.service}" since rollback`;

  if (healthy && deps.probe) {
    const probeResult = await deps.probe.check(job);
    healthy = probeResult.healthy;
    reason = probeResult.reason;
  }

  if (healthy) {
    await deps.repository.updateRollbackExecution(
      job.environmentId,
      job.rollbackExecutionId,
      {
        healthCheckStatus: "passed",
        verifiedAt: nowIso,
      }
    );
    const updatedIncident = await deps.repository.updateIncident(
      job.environmentId,
      job.incidentId,
      {
        status: "resolved",
        resolvedAt: nowIso,
      }
    );

    let postRecoveryResult: AsyncRepoHygieneResult | null = null;
    if (job.postRecoveryAction && deps.registry) {
      postRecoveryResult = await maybeExecutePostRecoveryAction({
        environment,
        action: job.postRecoveryAction,
        repository: deps.repository,
        registry: deps.registry,
        encryptionKey: deps.encryptionKey,
      });
      if (postRecoveryResult.attempted) {
        reason = `${reason}. Post-recovery: ${postRecoveryResult.message}`;
      }
    }

    const outcome: HealthCheckOutcome = {
      healthy: true,
      cooldownTriggered: false,
      reason,
      postRecoveryResult,
    };
    if (deps.slackNotifier && updatedIncident) {
      await deps.slackNotifier.postHealthCheckUpdate({
        environment,
        incident: updatedIncident,
        service: job.service,
        outcome,
      });
    }
    return outcome;
  }

  await deps.repository.updateRollbackExecution(
    job.environmentId,
    job.rollbackExecutionId,
    {
      healthCheckStatus: "failed",
      verifiedAt: nowIso,
    }
  );

  let cooldownTriggered = false;
  if (environment.cooldownOnHealthCheckFailure) {
    await deps.guardrailStore.triggerCooldown(
      environment.id,
      job.service,
      environment.cooldownMinutes,
      nowMs
    );
    cooldownTriggered = true;
  }

  const outcome: HealthCheckOutcome = {
    healthy: false,
    cooldownTriggered,
    reason,
  };
  if (deps.slackNotifier) {
    const incident = await deps.repository.findIncidentById(
      job.environmentId,
      job.incidentId
    );
    if (incident) {
      await deps.slackNotifier.postHealthCheckUpdate({
        environment,
        incident,
        service: job.service,
        outcome,
      });
    }
  }

  return outcome;
}
