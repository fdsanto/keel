import { Worker } from "bullmq";
import { closeDb } from "@/db";
import { registerBuiltInAdapters } from "@/lib/adapters/bootstrap";
import { adapterRegistry } from "@/lib/adapters/registry";
import { SlackApiNotifier } from "@/lib/adapters/slack";
import { RedisGuardrailStore } from "@/lib/engine/redis-guardrail-store";
import { DrizzleKeelRepository } from "@/lib/ingest/drizzle-repository";
import {
  HEALTH_CHECK_QUEUE_NAME,
  runPostRollbackHealthCheck,
  type PostRollbackHealthCheckJob,
} from "./health-check";
import { closeRedisClient, createRedisConnection, getRedisClient } from "./redis";

export function startHealthCheckWorker() {
  registerBuiltInAdapters(adapterRegistry);
  const repository = new DrizzleKeelRepository();
  const guardrailStore = new RedisGuardrailStore(getRedisClient());
  const slackNotifier = new SlackApiNotifier({ repository });

  const worker = new Worker<PostRollbackHealthCheckJob>(
    HEALTH_CHECK_QUEUE_NAME,
    async (job) => {
      const outcome = await runPostRollbackHealthCheck(job.data, {
        repository,
        guardrailStore,
        registry: adapterRegistry,
        slackNotifier,
      });
      console.log(
        `[keel-worker] Health check ${job.id} (${job.data.service}): healthy=${outcome.healthy} cooldown=${outcome.cooldownTriggered} — ${outcome.reason}`
      );
      return outcome;
    },
    {
      connection: createRedisConnection(),
      concurrency: 5,
    }
  );

  worker.on("failed", (job, err) => {
    console.error(
      `[keel-worker] Health check job ${job?.id ?? "unknown"} failed:`,
      err
    );
  });

  return worker;
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("worker.ts");

if (isDirectExecution) {
  const worker = startHealthCheckWorker();
  console.log(
    `[keel-worker] Listening on queue "${HEALTH_CHECK_QUEUE_NAME}"...`
  );

  const shutdown = async (signal: string) => {
    console.log(`[keel-worker] Received ${signal}, shutting down...`);
    await worker.close();
    await closeRedisClient();
    await closeDb();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
