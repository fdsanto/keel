import Redis from "ioredis";

declare global {
  var __keelRedisClient: Redis | undefined;
}

export function createRedisConnection(
  redisUrl: string = process.env.REDIS_URL ?? "redis://localhost:6379"
): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
}

export function getRedisClient(): Redis {
  if (!globalThis.__keelRedisClient) {
    globalThis.__keelRedisClient = createRedisConnection();
  }
  return globalThis.__keelRedisClient;
}

export async function closeRedisClient(): Promise<void> {
  if (globalThis.__keelRedisClient) {
    await globalThis.__keelRedisClient.quit();
    globalThis.__keelRedisClient = undefined;
  }
}
