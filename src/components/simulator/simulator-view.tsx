"use client";

import * as React from "react";
import Link from "next/link";
import {
  ArrowRight,
  CheckCircle2,
  FlaskConical,
  Loader2,
  Lock,
  Play,
  ShieldAlert,
} from "lucide-react";
import {
  isProdEnvironment,
  useEnvironment,
} from "@/components/shell/environment-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { RunSimulatorResult } from "@/lib/simulator/runner";
import {
  SIMULATOR_SCENARIOS,
  type SimulatorScenarioId,
} from "@/lib/simulator/scenarios";

export function SimulatorView() {
  const { activeEnv, loading: envLoading } = useEnvironment();
  const [runningId, setRunningId] = React.useState<SimulatorScenarioId | null>(
    null
  );
  const [result, setResult] = React.useState<RunSimulatorResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setResult(null);
    setError(null);
  }, [activeEnv?.id]);

  const isProd = isProdEnvironment(activeEnv);

  const handleRunScenario = async (scenarioId: SimulatorScenarioId) => {
    if (!activeEnv || isProd) return;
    setRunningId(scenarioId);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenarioId }),
      });
      const json = (await res.json()) as RunSimulatorResult & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? "Simulation failed");
      }
      setResult(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Simulation failed");
    } finally {
      setRunningId(null);
    }
  };

  if (envLoading) {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <Skeleton className="h-8 w-52" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, idx) => (
            <Skeleton key={idx} className="h-56 w-full rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  if (!activeEnv) {
    return (
      <div className="mx-auto max-w-6xl rounded-lg border border-zinc-800 bg-zinc-900 p-8 text-center text-xs text-zinc-400">
        Select or create a non-production environment (QA or Staging) to run
        scenarios.
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
            Scenario Simulator
          </h1>
          <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
            Target: {activeEnv.name} ({activeEnv.slug}) • Dry-run rollbacks
            (no live vendor calls)
          </p>
        </div>
      </div>

      {/* Hard Production Safety Lock */}
      {isProd && (
        <div className="flex items-start gap-3 rounded-lg border border-red-500/40 bg-red-950/30 p-4 text-xs text-red-200">
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
          <div>
            <div className="font-semibold text-red-100">
              Simulator is locked in {activeEnv.name}
            </div>
            <p className="mt-0.5 text-red-300/90">
              Switch the top-bar Environment Switcher to QA or Staging to inject
              mock P0 scenarios.
            </p>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* Scenario Cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {SIMULATOR_SCENARIOS.map((scenario) => {
          const isRunning = runningId === scenario.id;
          return (
            <Card
              key={scenario.id}
              className="flex flex-col justify-between"
            >
              <CardHeader className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <FlaskConical className="h-4 w-4 text-blue-400" />
                  <Badge variant="neutral" className="font-mono">
                    +{scenario.noisyChangesCount} noise events
                  </Badge>
                </div>
                <CardTitle className="leading-snug">{scenario.title}</CardTitle>
                <p className="text-xs leading-relaxed text-zinc-400">
                  {scenario.subtitle}
                </p>
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="space-y-1.5 rounded-md border border-zinc-800 bg-zinc-950/70 p-3 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">Culprit</span>
                    <span className="font-mono text-blue-400">
                      {scenario.culpritType}
                    </span>
                  </div>
                  <div className="pt-1 text-zinc-300">
                    {scenario.expectedOutcome}
                  </div>
                </div>

                <Button
                  className="w-full"
                  disabled={isProd || runningId !== null}
                  onClick={() => void handleRunScenario(scenario.id)}
                >
                  {isRunning ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  Run Scenario
                </Button>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* Live Result Inspector */}
      {result && (
        <Card className="border-zinc-700">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              <CardTitle>Simulation Complete</CardTitle>
              <Badge variant="blue" className="font-mono">
                {result.injectedChangesCount} changes injected
              </Badge>
              <Badge variant="neutral" className="font-mono">
                Incident {result.incident.id.slice(0, 8)}
              </Badge>
            </div>
            <Link href="/">
              <Button size="sm" variant="outline">
                Open in Incident Timeline
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </Link>
          </CardHeader>

          <CardContent className="space-y-4 pt-4 text-xs">
            {/* Policy Evaluation Summary */}
            {result.policyDecision && (
              <div className="rounded-md border border-zinc-800 bg-zinc-950/70 p-3.5 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-zinc-300">
                    Policy Evaluation:
                  </span>
                  <Badge variant="neutral">
                    Configured: {result.policyDecision.configuredMode}
                  </Badge>
                  <ArrowRight className="h-3.5 w-3.5 text-zinc-500" />
                  <Badge
                    variant={
                      result.policyDecision.effectiveMode === "auto_heal"
                        ? "emerald"
                        : result.policyDecision.effectiveMode === "one_click"
                          ? "blue"
                          : "amber"
                    }
                  >
                    Effective: {result.policyDecision.effectiveMode}
                  </Badge>
                </div>

                {result.policyDecision.reasons.length > 0 && (
                  <div className="flex items-start gap-2 text-zinc-400">
                    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>{result.policyDecision.reasons.join(" · ")}</span>
                  </div>
                )}

                {result.rollback?.executed && (
                  <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 font-mono text-[11px] text-emerald-300">
                    {result.rollback.message}
                  </div>
                )}
              </div>
            )}

            {/* Top Suspect & Ranking Table */}
            <div className="overflow-hidden rounded-md border border-zinc-800">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-zinc-800 bg-zinc-950/70 text-[11px] uppercase tracking-wider text-zinc-400">
                  <tr>
                    <th className="w-14 px-3 py-2 font-medium">Rank</th>
                    <th className="w-24 px-3 py-2 font-medium">Score</th>
                    <th className="px-3 py-2 font-medium">Scoring Reasons</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/80">
                  {result.incident.rankedSuspects
                    .slice(0, 6)
                    .map((suspect, idx) => (
                      <tr
                        key={suspect.changeEventId}
                        className={idx === 0 ? "bg-emerald-500/[0.04]" : ""}
                      >
                        <td className="px-3 py-2 font-mono text-zinc-300">
                          #{idx + 1}
                        </td>
                        <td className="px-3 py-2">
                          <Badge
                            variant={idx === 0 ? "emerald" : "neutral"}
                            className="font-mono"
                          >
                            {suspect.score}/100
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-zinc-300">
                          {idx === 0 && result.topSuspect && (
                            <div className="mb-1 font-medium text-zinc-100">
                              {result.topSuspect.summary}{" "}
                              <span className="font-mono text-[11px] text-blue-400">
                                ({result.topSuspect.changeType})
                              </span>
                            </div>
                          )}
                          <div className="text-[11px] text-zinc-400">
                            {suspect.reasons.join(" · ")}
                          </div>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
