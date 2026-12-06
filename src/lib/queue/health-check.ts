import { Queue } from "bullmq";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import type { KeelRepository } from "@/lib/ingest/repository";
import { createRedisConnection } from "./redis";

export const HEALTH_CHECK_QUEUE_NAME = "keel-post-rollback-health-check";
export const DEFAULT_HEALTH_CHECK_DELAY_MS = 5 * 60_000;

export interface PostRollbackHealthCheckJob {
  environmentId: string;
  incidentId: string;
  rollbackExecutionId: string;
  service: string;
  rollbackCompletedAt: string; // ISO-8601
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
    await deps.repository.updateIncident(job.environmentId, job.incidentId, {
      status: "resolved",
      resolvedAt: nowIso,
    });
    return {
      healthy: true,
      cooldownTriggered: false,
      reason,
    };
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

  return {
    healthy: false,
    cooldownTriggered,
    reason,
  };
}
