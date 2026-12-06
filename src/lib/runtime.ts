import { registerBuiltInAdapters } from "@/lib/adapters/bootstrap";
import { adapterRegistry } from "@/lib/adapters/registry";
import { SlackApiNotifier } from "@/lib/adapters/slack";
import { RedisGuardrailStore } from "@/lib/engine/redis-guardrail-store";
import { DrizzleKeelRepository } from "@/lib/ingest/drizzle-repository";
import type { IngestWebhookDeps } from "@/lib/ingest/pipeline";
import { BullMqHealthCheckScheduler } from "@/lib/queue/health-check";
import { getRedisClient } from "@/lib/queue/redis";

declare global {
  var __keelRuntimeDeps: IngestWebhookDeps | undefined;
}

/**
 * Lazily instantiates production runtime dependencies for Next.js API routes.
 */
export function getRuntimeDeps(): IngestWebhookDeps {
  if (!globalThis.__keelRuntimeDeps) {
    registerBuiltInAdapters(adapterRegistry);
    const repository = new DrizzleKeelRepository();
    globalThis.__keelRuntimeDeps = {
      repository,
      registry: adapterRegistry,
      guardrailStore: new RedisGuardrailStore(getRedisClient()),
      healthCheckScheduler: new BullMqHealthCheckScheduler(),
      slackNotifier: new SlackApiNotifier({ repository }),
    };
  }
  return globalThis.__keelRuntimeDeps;
}
