export type SimulatorScenarioId =
  | "flag_vs_deploy_tiebreaker"
  | "tenant_setting_culprit"
  | "stateful_hard_block";

export interface SimulatorScenarioPreset {
  id: SimulatorScenarioId;
  title: string;
  subtitle: string;
  noisyChangesCount: number;
  culpritType: string;
  expectedOutcome: string;
}

export const SIMULATOR_SCENARIOS: readonly SimulatorScenarioPreset[] = [
  {
    id: "flag_vs_deploy_tiebreaker",
    title: "Feature Flag vs. Release Deploy (Tie-Breaker)",
    subtitle:
      "8 noisy background changes + 1 global ArgoCD deploy (0m ago) + 1 reversible LaunchDarkly flag (8m ago) + P0 checkout outage.",
    noisyChangesCount: 8,
    culpritType: "feature_flag (toggle_flag_off)",
    expectedOutcome:
      "Blast-radius tie-breaker ranks the feature flag #1 ahead of the full release deploy (within 10 pts).",
  },
  {
    id: "tenant_setting_culprit",
    title: "Tenant-Targeted Setting Regression",
    subtitle:
      "10 noisy multi-tenant changes + 1 tenant_setting update for tenant-enterprise-42 (3m ago) + P0 checkout failure for that tenant.",
    noisyChangesCount: 10,
    culpritType: "tenant_setting (revert_tenant_setting)",
    expectedOutcome:
      "Exact tenant overlap (+35) isolates the single culprit at confidence >= 95.",
  },
  {
    id: "stateful_hard_block",
    title: "Stateful Infra Change (Circuit-Breaker Block)",
    subtitle:
      "4 noisy changes + 1 stateful Redis FLUSHDB infra event (1m ago) + P0 checkout outage.",
    noisyChangesCount: 4,
    culpritType: "infra (flush_redis_db, stateful: true)",
    expectedOutcome:
      "Hard circuit breaker blocks auto_heal and downgrades to notify_only regardless of score.",
  },
] as const;
