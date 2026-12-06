export interface GuardrailStore {
  /**
   * Returns the number of automated rollbacks executed for `(environmentId, service)`
   * within the trailing `windowMinutes` sliding window ending at `nowMs`.
   */
  getAutoRollbackCount(
    environmentId: string,
    service: string,
    windowMinutes: number,
    nowMs?: number
  ): Promise<number>;

  /**
   * Records an automated rollback timestamp for `(environmentId, service)`.
   */
  recordAutoRollback(
    environmentId: string,
    service: string,
    windowMinutes: number,
    nowMs?: number
  ): Promise<void>;

  /**
   * Returns true if automation for `(environmentId, service)` is currently locked
   * due to a failed post-rollback 5-minute health check.
   */
  isInCooldown(
    environmentId: string,
    service: string,
    nowMs?: number
  ): Promise<boolean>;

  /**
   * Locks automated rollbacks for `(environmentId, service)` for `cooldownMinutes`.
   */
  triggerCooldown(
    environmentId: string,
    service: string,
    cooldownMinutes: number,
    nowMs?: number
  ): Promise<void>;

  /**
   * Manually clears an active cooldown lock for `(environmentId, service)`.
   */
  clearCooldown(environmentId: string, service: string): Promise<void>;
}

/**
 * Deterministic in-memory GuardrailStore for unit tests and @tanstack/oracles campaigns.
 * Semantics match `RedisGuardrailStore` (sliding-window rate limit + TTL cooldown).
 */
export class InMemoryGuardrailStore implements GuardrailStore {
  private readonly rollbackTimestamps = new Map<string, number[]>();
  private readonly cooldownUntilMs = new Map<string, number>();

  private key(environmentId: string, service: string): string {
    return `${environmentId}::${service}`;
  }

  private prune(key: string, cutoffMs: number): number[] {
    const existing = this.rollbackTimestamps.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoffMs);
    if (active.length === 0) {
      this.rollbackTimestamps.delete(key);
    } else {
      this.rollbackTimestamps.set(key, active);
    }
    return active;
  }

  async getAutoRollbackCount(
    environmentId: string,
    service: string,
    windowMinutes: number,
    nowMs: number = Date.now()
  ): Promise<number> {
    if (windowMinutes <= 0) return 0;
    const cutoffMs = nowMs - windowMinutes * 60_000;
    const active = this.prune(this.key(environmentId, service), cutoffMs);
    return active.filter((ts) => ts <= nowMs).length;
  }

  async recordAutoRollback(
    environmentId: string,
    service: string,
    windowMinutes: number,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (windowMinutes <= 0) return;
    const k = this.key(environmentId, service);
    const cutoffMs = nowMs - windowMinutes * 60_000;
    const active = this.prune(k, cutoffMs);
    active.push(nowMs);
    this.rollbackTimestamps.set(k, active);
  }

  async isInCooldown(
    environmentId: string,
    service: string,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    const k = this.key(environmentId, service);
    const until = this.cooldownUntilMs.get(k);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.cooldownUntilMs.delete(k);
      return false;
    }
    return true;
  }

  async triggerCooldown(
    environmentId: string,
    service: string,
    cooldownMinutes: number,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (cooldownMinutes <= 0) return;
    const k = this.key(environmentId, service);
    const nextUntil = nowMs + cooldownMinutes * 60_000;
    const prevUntil = this.cooldownUntilMs.get(k) ?? 0;
    this.cooldownUntilMs.set(k, Math.max(prevUntil, nextUntil));
  }

  async clearCooldown(environmentId: string, service: string): Promise<void> {
    this.cooldownUntilMs.delete(this.key(environmentId, service));
  }
}
