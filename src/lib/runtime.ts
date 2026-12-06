import { registerBuiltInAdapters } from "@/lib/adapters/bootstrap";
import { adapterRegistry } from "@/lib/adapters/registry";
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
    globalThis.__keelRuntimeDeps = {
      repository: new DrizzleKeelRepository(),
      registry: adapterRegistry,
      guardrailStore: new RedisGuardrailStore(getRedisClient()),
      healthCheckScheduler: new BullMqHealthCheckScheduler(),
    };
  }
  return globalThis.__keelRuntimeDeps;
}
