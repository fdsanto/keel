"use client";

import * as React from "react";
import Link from "next/link";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FlaskConical,
  Loader2,
  Lock,
  Plug,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  isProdEnvironment,
  useEnvironment,
} from "@/components/shell/environment-context";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  HealthCheckStatus,
  IncidentStatus,
  Severity,
} from "@/lib/adapters/types";
import type {
  EnrichedIncident,
  EnrichedSuspect,
  EnvironmentTimelineData,
} from "@/lib/timeline/types";
import { cn } from "@/lib/utils";

function SeverityBadge({ severity }: { severity: Severity }) {
  if (severity === "p0") return <Badge variant="red">P0</Badge>;
  if (severity === "p1") return <Badge variant="amber">P1</Badge>;
  return <Badge variant="neutral">P2</Badge>;
}

function IncidentStatusBadge({ status }: { status: IncidentStatus }) {
  switch (status) {
    case "open":
      return <Badge variant="red">Open</Badge>;
    case "verifying":
      return <Badge variant="amber">Verifying</Badge>;
    case "rolled_back":
      return <Badge variant="blue">Rolled Back</Badge>;
    case "rollback_failed":
      return <Badge variant="red">Rollback Failed</Badge>;
    case "resolved":
      return <Badge variant="emerald">Resolved</Badge>;
    case "dismissed":
      return <Badge variant="neutral">Dismissed</Badge>;
  }
}

function HealthCheckBadge({ status }: { status: HealthCheckStatus }) {
  switch (status) {
    case "passed":
      return <Badge variant="emerald">5m Check: Passed</Badge>;
    case "failed":
      return <Badge variant="red">5m Check: Failed</Badge>;
    case "pending":
      return <Badge variant="amber">5m Check: Pending</Badge>;
    case "skipped":
      return <Badge variant="neutral">5m Check: Skipped</Badge>;
  }
}

export function IncidentTimelineView() {
  const { activeEnv, loading: envLoading } = useEnvironment();
  const [data, setData] = React.useState<EnvironmentTimelineData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [incidentFilter, setIncidentFilter] = React.useState<
    "all" | "open" | "rolled_back" | "resolved" | "dismissed"
  >("all");
  const [expandedIncidentId, setExpandedIncidentId] = React.useState<
    string | null
  >(null);

  const [feedFilter, setFeedFilter] = React.useState<
    "all" | "symptom" | "change" | "rollback"
  >("all");
  const [serviceSearch, setServiceSearch] = React.useState("");

  const [actionLoadingId, setActionLoadingId] = React.useState<string | null>(
    null
  );
  const [actionFeedback, setActionFeedback] = React.useState<string | null>(
    null
  );
  const [pendingProdApproval, setPendingProdApproval] = React.useState<{
    incident: EnrichedIncident;
    suspect: EnrichedSuspect;
  } | null>(null);

  const loadTimeline = React.useCallback(async () => {
    if (!activeEnv) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}/timeline`, {
        cache: "no-store",
      });
      const json = (await res.json()) as EnvironmentTimelineData & {
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? "Failed to load timeline");
      setData(json);
      setExpandedIncidentId((prev) => {
        if (prev && json.incidents.some((i) => i.id === prev)) return prev;
        return json.incidents[0]?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load timeline");
    } finally {
      setLoading(false);
    }
  }, [activeEnv]);

  React.useEffect(() => {
    setActionFeedback(null);
    void loadTimeline();
  }, [loadTimeline]);

  const executeIncidentAction = async (
    incidentId: string,
    action: "approve_rollback" | "dismiss",
    changeEventId?: string
  ) => {
    if (!activeEnv) return;
    setActionLoadingId(`${incidentId}:${action}`);
    setError(null);
    setActionFeedback(null);
    try {
      const res = await fetch(
        `/api/environments/${activeEnv.id}/incidents/${incidentId}/actions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, changeEventId }),
        }
      );
      const json = (await res.json()) as {
        error?: string;
        rollback?: { success: boolean; message: string } | null;
      };
      if (!res.ok) {
        throw new Error(json.error ?? "Incident action failed");
      }
      if (action === "dismiss") {
        setActionFeedback("Incident dismissed.");
      } else if (json.rollback) {
        setActionFeedback(
          json.rollback.success
            ? `Rollback executed: ${json.rollback.message}`
            : `Rollback failed: ${json.rollback.message}`
        );
      }
      await loadTimeline();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Incident action failed");
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleApproveClick = (
    incident: EnrichedIncident,
    suspect: EnrichedSuspect
  ) => {
    if (isProdEnvironment(activeEnv)) {
      setPendingProdApproval({ incident, suspect });
      return;
    }
    void executeIncidentAction(
      incident.id,
      "approve_rollback",
      suspect.changeEventId
    );
  };

  const filteredIncidents = React.useMemo(() => {
    if (!data) return [];
    return data.incidents.filter((inc) => {
      if (incidentFilter === "all") return true;
      if (incidentFilter === "open") {
        return inc.status === "open" || inc.status === "verifying";
      }
      if (incidentFilter === "rolled_back") {
        return inc.status === "rolled_back" || inc.status === "rollback_failed";
      }
      return inc.status === incidentFilter;
    });
  }, [data, incidentFilter]);

  const filteredFeed = React.useMemo(() => {
    if (!data) return [];
    const q = serviceSearch.trim().toLowerCase();
    return data.feed.filter((entry) => {
      if (feedFilter !== "all" && entry.kind !== feedFilter) return false;
      if (!q) return true;
      if (entry.kind === "rollback") {
        return (
          entry.actionName.toLowerCase().includes(q) ||
          entry.connectorType.toLowerCase().includes(q) ||
          (entry.message ?? "").toLowerCase().includes(q)
        );
      }
      return (
        entry.service.toLowerCase().includes(q) ||
        entry.source.toLowerCase().includes(q) ||
        (entry.kind === "symptom" ? entry.title : entry.summary)
          .toLowerCase()
          .includes(q)
      );
    });
  }, [data, feedFilter, serviceSearch]);

  if (envLoading) {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <Skeleton className="h-8 w-52" />
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-20 w-full rounded-lg" />
          ))}
        </div>
        <Skeleton className="h-72 w-full rounded-lg" />
      </div>
    );
  }

  if (!activeEnv) {
    return (
      <div className="mx-auto max-w-6xl rounded-lg border border-zinc-800 bg-zinc-900 p-8 text-center text-xs text-zinc-400">
        Select or create an environment to inspect incidents and event activity.
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
            Incident Timeline
          </h1>
          <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
            Environment: {activeEnv.name} ({activeEnv.slug})
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!isProdEnvironment(activeEnv) && (
            <Link href="/simulator">
              <Button size="sm" variant="outline">
                <FlaskConical className="h-3.5 w-3.5" />
                Run Simulator
              </Button>
            </Link>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => void loadTimeline()}
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            />
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {actionFeedback && (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          {actionFeedback}
        </div>
      )}

      {/* Summary Strip */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Open Incidents
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-red-400">
            {loading ? "—" : (data?.counts.open ?? 0)}
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Rolled Back
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-blue-400">
            {loading ? "—" : (data?.counts.rolledBack ?? 0)}
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Resolved
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-emerald-400">
            {loading ? "—" : (data?.counts.resolved ?? 0)}
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Ingested Events
          </div>
          <div className="mt-1.5 flex items-baseline gap-2 font-mono text-sm">
            <span className="text-red-400">
              {loading ? "—" : (data?.counts.symptoms ?? 0)} sym
            </span>
            <span className="text-zinc-600">/</span>
            <span className="text-blue-400">
              {loading ? "—" : (data?.counts.changes ?? 0)} chg
            </span>
            <span className="text-zinc-600">/</span>
            <span className="text-emerald-400">
              {loading ? "—" : (data?.counts.rollbacks ?? 0)} rb
            </span>
          </div>
        </Card>
      </div>

      {/* Section 1: Incidents & Ranked Suspects */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Correlated Incidents
          </h2>
          <div className="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
            {(
              [
                ["all", "All"],
                ["open", "Open"],
                ["rolled_back", "Rolled Back"],
                ["resolved", "Resolved"],
                ["dismissed", "Dismissed"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setIncidentFilter(key)}
                className={cn(
                  "rounded px-2.5 py-1 font-medium transition-colors cursor-pointer",
                  incidentFilter === key
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, idx) => (
              <Skeleton key={idx} className="h-24 w-full rounded-lg" />
            ))}
          </div>
        ) : filteredIncidents.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-3 py-10 text-center">
              <p className="text-xs text-zinc-400">
                No incidents recorded for{" "}
                <strong className="text-zinc-200">{activeEnv.name}</strong>.
              </p>
              <div className="flex flex-wrap gap-2">
                {!isProdEnvironment(activeEnv) && (
                  <Link href="/simulator">
                    <Button size="sm">
                      <FlaskConical className="h-3.5 w-3.5" />
                      Fire Mock P0 Scenario
                    </Button>
                  </Link>
                )}
                <Link href="/integrations">
                  <Button size="sm" variant="outline">
                    <Plug className="h-3.5 w-3.5" />
                    Configure Integrations
                  </Button>
                </Link>
              </div>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-3">
            {filteredIncidents.map((incident) => {
              const isExpanded = expandedIncidentId === incident.id;
              const topSuspect = incident.suspects[0];
              const isActionable =
                incident.status === "open" || incident.status === "verifying";

              return (
                <Card key={incident.id} className="overflow-hidden">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedIncidentId(isExpanded ? null : incident.id)
                    }
                    className="flex w-full items-center justify-between gap-4 px-4 py-3.5 text-left hover:bg-zinc-800/30 transition-colors cursor-pointer"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {isExpanded ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-zinc-500" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-zinc-500" />
                      )}
                      {incident.symptom && (
                        <SeverityBadge severity={incident.symptom.severity} />
                      )}
                      <IncidentStatusBadge status={incident.status} />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-zinc-100">
                          {incident.symptom?.title ?? "Incident"}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-500">
                          <span className="text-zinc-300">
                            {incident.symptom?.service ?? "unknown"}
                          </span>
                          {incident.symptom?.tenantId && (
                            <span>tenant:{incident.symptom.tenantId}</span>
                          )}
                          <span>
                            {new Date(incident.createdAt).toLocaleString()}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {topSuspect && (
                        <Badge variant="blue" className="font-mono">
                          Top Suspect: {topSuspect.score}/100
                        </Badge>
                      )}
                      {incident.rollbacks[0] && (
                        <HealthCheckBadge
                          status={incident.rollbacks[0].healthCheckStatus}
                        />
                      )}
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="space-y-4 border-t border-zinc-800 bg-zinc-950/60 px-4 py-4">
                      {/* Ranked Suspects */}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                            Ranked Suspects ({incident.suspects.length})
                          </h3>
                          {isActionable && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={
                                actionLoadingId === `${incident.id}:dismiss`
                              }
                              onClick={() =>
                                void executeIncidentAction(
                                  incident.id,
                                  "dismiss"
                                )
                              }
                            >
                              Dismiss Incident
                            </Button>
                          )}
                        </div>

                        {incident.suspects.length === 0 ? (
                          <div className="rounded-md border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-500">
                            No candidate change events found in the 60-minute
                            lookback window.
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {incident.suspects.slice(0, 5).map((suspect, idx) => {
                              const chg = suspect.change;
                              const preview = suspect.policyPreview;
                              const canApprove =
                                isActionable &&
                                Boolean(preview?.canExecuteRollback) &&
                                Boolean(preview?.allowOneClickApprove);
                              const isTieBroken = suspect.reasons.some((r) =>
                                r.includes("Blast-radius tie-breaker")
                              );

                              return (
                                <div
                                  key={suspect.changeEventId}
                                  className="rounded-md border border-zinc-800 bg-zinc-900 p-3"
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-3">
                                    <div className="min-w-0 space-y-1">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-mono text-xs font-semibold text-zinc-400">
                                          #{idx + 1}
                                        </span>
                                        <Badge
                                          variant={
                                            suspect.score >= 80
                                              ? "emerald"
                                              : "neutral"
                                          }
                                          className="font-mono"
                                        >
                                          {suspect.score}/100
                                        </Badge>
                                        {chg && (
                                          <>
                                            <Badge variant="blue">
                                              {chg.changeType}
                                            </Badge>
                                            <span className="font-mono text-[11px] text-zinc-400">
                                              {chg.source}
                                            </span>
                                          </>
                                        )}
                                        {chg?.stateful && (
                                          <Badge variant="amber">
                                            <Lock className="h-2.5 w-2.5" />
                                            Stateful
                                          </Badge>
                                        )}
                                        {isTieBroken && (
                                          <Badge variant="emerald">
                                            Tie-Breaker Priority
                                          </Badge>
                                        )}
                                      </div>

                                      <div className="text-xs font-medium text-zinc-100">
                                        {chg?.summary ?? suspect.changeEventId}
                                      </div>

                                      <ul className="space-y-0.5 text-[11px] text-zinc-400">
                                        {suspect.reasons.map((reason) => (
                                          <li key={reason}>• {reason}</li>
                                        ))}
                                      </ul>

                                      {preview &&
                                        preview.triggeredBreakers.length > 0 && (
                                          <div className="flex items-start gap-1.5 pt-1 text-[11px] text-amber-300">
                                            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                            <span>
                                              {preview.reasons.join(" · ")}
                                            </span>
                                          </div>
                                        )}
                                    </div>

                                    {isActionable && chg && (
                                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                                        <Button
                                          size="sm"
                                          variant={
                                            canApprove
                                              ? "destructive"
                                              : "outline"
                                          }
                                          disabled={
                                            !canApprove ||
                                            actionLoadingId ===
                                              `${incident.id}:approve_rollback`
                                          }
                                          onClick={() =>
                                            handleApproveClick(
                                              incident,
                                              suspect
                                            )
                                          }
                                        >
                                          {actionLoadingId ===
                                          `${incident.id}:approve_rollback` ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                          ) : (
                                            <RotateCcw className="h-3.5 w-3.5" />
                                          )}
                                          Approve:{" "}
                                          {chg.rollbackAction ?? "Rollback"}
                                        </Button>
                                        {!canApprove && preview && (
                                          <span className="font-mono text-[10px] text-zinc-500">
                                            Mode: {preview.effectiveMode}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {/* Rollback Audit Log */}
                      {incident.rollbacks.length > 0 && (
                        <div className="space-y-2">
                          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                            Rollback Audit Log
                          </h3>
                          <div className="space-y-1.5">
                            {incident.rollbacks.map((rb) => (
                              <div
                                key={rb.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  {rb.status === "succeeded" ? (
                                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                                  ) : (
                                    <XCircle className="h-3.5 w-3.5 text-red-400" />
                                  )}
                                  <span className="font-mono text-zinc-100">
                                    {rb.connectorType}/{rb.actionName}
                                  </span>
                                  <Badge variant="neutral">{rb.modeUsed}</Badge>
                                  <span className="font-mono text-[11px] text-zinc-500">
                                    by {rb.triggeredBy}
                                  </span>
                                  {rb.message && (
                                    <span className="text-zinc-400">
                                      — {rb.message}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2">
                                  <HealthCheckBadge
                                    status={rb.healthCheckStatus}
                                  />
                                  {rb.externalUrl && (
                                    <a
                                      href={rb.externalUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-zinc-400 hover:text-zinc-100"
                                    >
                                      <ExternalLink className="h-3.5 w-3.5" />
                                    </a>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Unified Chronological Feed */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Unified Event Feed
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-56">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
              <Input
                placeholder="Filter by service or text..."
                className="pl-8"
                value={serviceSearch}
                onChange={(e) => setServiceSearch(e.target.value)}
              />
            </div>

            <div className="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
              {(
                [
                  ["all", "All"],
                  ["symptom", "Symptoms"],
                  ["change", "Changes"],
                  ["rollback", "Rollbacks"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFeedFilter(key)}
                  className={cn(
                    "rounded px-2.5 py-1 font-medium transition-colors cursor-pointer",
                    feedFilter === key
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <Card>
          <CardHeader className="sr-only">
            <CardTitle>Chronological Feed</CardTitle>
          </CardHeader>
          <div className="divide-y divide-zinc-800/80">
            {loading ? (
              Array.from({ length: 5 }).map((_, idx) => (
                <div key={idx} className="p-3.5">
                  <Skeleton className="h-5 w-full" />
                </div>
              ))
            ) : filteredFeed.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-zinc-500">
                No events match the current filter.
              </div>
            ) : (
              filteredFeed.map((entry) => (
                <div
                  key={`${entry.kind}:${entry.id}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs hover:bg-zinc-800/30 transition-colors"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      className={cn(
                        "h-2 w-2 shrink-0 rounded-full",
                        entry.kind === "symptom" && "bg-red-500",
                        entry.kind === "change" && "bg-blue-500",
                        entry.kind === "rollback" &&
                          (entry.status === "succeeded"
                            ? "bg-emerald-500"
                            : "bg-red-500")
                      )}
                    />
                    <span className="w-20 shrink-0 font-mono text-[11px] text-zinc-500">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>

                    {entry.kind === "symptom" && (
                      <>
                        <SeverityBadge severity={entry.severity} />
                        <span className="font-mono text-zinc-300">
                          {entry.service}
                        </span>
                        <span className="truncate text-zinc-100">
                          {entry.title}
                        </span>
                      </>
                    )}

                    {entry.kind === "change" && (
                      <>
                        <Badge variant="blue">{entry.changeType}</Badge>
                        <span className="font-mono text-zinc-300">
                          {entry.service}
                        </span>
                        <span className="truncate text-zinc-100">
                          {entry.summary}
                        </span>
                      </>
                    )}

                    {entry.kind === "rollback" && (
                      <>
                        <Badge
                          variant={
                            entry.status === "succeeded" ? "emerald" : "red"
                          }
                        >
                          Rollback
                        </Badge>
                        <span className="font-mono text-zinc-200">
                          {entry.connectorType}/{entry.actionName}
                        </span>
                        <span className="truncate text-zinc-400">
                          {entry.message ?? entry.triggeredBy}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-zinc-500">
                    {entry.kind !== "rollback" && <span>{entry.source}</span>}
                    {entry.kind !== "rollback" && entry.tenantId && (
                      <span>tenant:{entry.tenantId}</span>
                    )}
                    {entry.kind === "change" && entry.stateful && (
                      <Badge variant="amber">Stateful</Badge>
                    )}
                    {entry.kind === "rollback" && (
                      <HealthCheckBadge status={entry.healthCheckStatus} />
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </Card>
      </section>

      {/* Prod Manual Rollback Confirmation */}
      <AlertDialog
        open={pendingProdApproval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingProdApproval(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Execute Rollback in {activeEnv.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This will immediately execute{" "}
              <code className="font-mono text-zinc-200">
                {pendingProdApproval?.suspect.change?.rollbackAction}
              </code>{" "}
              on{" "}
              <code className="font-mono text-zinc-200">
                {pendingProdApproval?.suspect.change?.service}
              </code>{" "}
              in production and schedule a 5-minute health check.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">Cancel</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                onClick={() => {
                  if (pendingProdApproval) {
                    void executeIncidentAction(
                      pendingProdApproval.incident.id,
                      "approve_rollback",
                      pendingProdApproval.suspect.changeEventId
                    );
                  }
                  setPendingProdApproval(null);
                }}
              >
                Confirm Prod Rollback
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
