import crypto from "node:crypto";
import type Redis from "ioredis";
import type { GuardrailStore } from "./guardrail-store";

const RATE_LIMIT_PREFIX = "keel:rl:rollback";
const COOLDOWN_PREFIX = "keel:cooldown:rollback";

/**
 * Redis-backed GuardrailStore using sliding-window Sorted Sets for rate limits
 * and PX-expiring keys for post-rollback health-check cooldown locks.
 * Every key is strictly partitioned by `environmentId` and `service`.
 */
export class RedisGuardrailStore implements GuardrailStore {
  constructor(private readonly redis: Redis) {}

  private rateLimitKey(environmentId: string, service: string): string {
    return `${RATE_LIMIT_PREFIX}:${environmentId}:${service}`;
  }

  private cooldownKey(environmentId: string, service: string): string {
    return `${COOLDOWN_PREFIX}:${environmentId}:${service}`;
  }

  async getAutoRollbackCount(
    environmentId: string,
    service: string,
    windowMinutes: number,
    nowMs: number = Date.now()
  ): Promise<number> {
    if (windowMinutes <= 0) return 0;
    const key = this.rateLimitKey(environmentId, service);
    const cutoffMs = nowMs - windowMinutes * 60_000;

    await this.redis.zremrangebyscore(key, "-inf", cutoffMs);
    return this.redis.zcount(key, `(${cutoffMs}`, nowMs);
  }

  async recordAutoRollback(
    environmentId: string,
    service: string,
    windowMinutes: number,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (windowMinutes <= 0) return;
    const key = this.rateLimitKey(environmentId, service);
    const cutoffMs = nowMs - windowMinutes * 60_000;
    const member = `${nowMs}:${crypto.randomUUID()}`;
    const ttlSeconds = Math.max(60, Math.ceil(windowMinutes * 60));

    const multi = this.redis.multi();
    multi.zremrangebyscore(key, "-inf", cutoffMs);
    multi.zadd(key, nowMs, member);
    multi.expire(key, ttlSeconds);
    await multi.exec();
  }

  async isInCooldown(
    environmentId: string,
    service: string,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    const key = this.cooldownKey(environmentId, service);
    const rawUntil = await this.redis.get(key);
    if (!rawUntil) return false;

    const untilMs = Number(rawUntil);
    if (Number.isNaN(untilMs)) return true;
    return nowMs < untilMs;
  }

  async triggerCooldown(
    environmentId: string,
    service: string,
    cooldownMinutes: number,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (cooldownMinutes <= 0) return;
    const key = this.cooldownKey(environmentId, service);
    const ttlMs = Math.ceil(cooldownMinutes * 60_000);
    const untilMs = nowMs + ttlMs;
    await this.redis.set(key, String(untilMs), "PX", ttlMs);
  }

  async clearCooldown(environmentId: string, service: string): Promise<void> {
    await this.redis.del(this.cooldownKey(environmentId, service));
  }
}
