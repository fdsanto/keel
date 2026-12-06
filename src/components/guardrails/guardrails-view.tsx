"use client";

import * as React from "react";
import {
  Check,
  Loader2,
  Lock,
  Save,
  Search,
  ShieldAlert,
} from "lucide-react";
import { ConnectorIcon } from "@/components/integrations/connector-icon";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { PolicyMode } from "@/lib/adapters/types";
import type { PolicyMatrixRow } from "@/lib/control-plane/types";
import { cn } from "@/lib/utils";

function rowKey(row: Pick<PolicyMatrixRow, "connectorType" | "actionName">) {
  return `${row.connectorType}:${row.actionName}`;
}

export function GuardrailsView() {
  const {
    activeEnv,
    loading: envLoading,
    updateActiveEnvironmentLocal,
  } = useEnvironment();

  // Section 1: Circuit Breakers local form state
  const [maxRollbacks, setMaxRollbacks] = React.useState(2);
  const [windowMinutes, setWindowMinutes] = React.useState(60);
  const [cooldownEnabled, setCooldownEnabled] = React.useState(true);
  const [cooldownMinutes, setCooldownMinutes] = React.useState(30);
  const [savingLimits, setSavingLimits] = React.useState(false);
  const [limitsSavedTick, setLimitsSavedTick] = React.useState(false);

  // Section 2: Policy Matrix state
  const [savedRows, setSavedRows] = React.useState<PolicyMatrixRow[]>([]);
  const [draftRows, setDraftRows] = React.useState<PolicyMatrixRow[]>([]);
  const [loadingMatrix, setLoadingMatrix] = React.useState(true);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [connectorFilter, setConnectorFilter] = React.useState("all");
  const [savingMatrix, setSavingMatrix] = React.useState(false);
  const [matrixSavedTick, setMatrixSavedTick] = React.useState(false);
  const [prodConfirmOpen, setProdConfirmOpen] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!activeEnv) return;
    setMaxRollbacks(activeEnv.rateLimitMaxRollbacks);
    setWindowMinutes(activeEnv.rateLimitWindowMinutes);
    setCooldownEnabled(activeEnv.cooldownOnHealthCheckFailure);
    setCooldownMinutes(activeEnv.cooldownMinutes);
  }, [activeEnv]);

  const loadPolicies = React.useCallback(async () => {
    if (!activeEnv) return;
    setLoadingMatrix(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}/policies`, {
        cache: "no-store",
      });
      const data = (await res.json()) as {
        policies?: PolicyMatrixRow[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Failed to load policies");
      const list = data.policies ?? [];
      setSavedRows(list);
      setDraftRows(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load policies");
    } finally {
      setLoadingMatrix(false);
    }
  }, [activeEnv]);

  React.useEffect(() => {
    void loadPolicies();
  }, [loadPolicies]);

  const limitsDirty =
    activeEnv !== null &&
    (maxRollbacks !== activeEnv.rateLimitMaxRollbacks ||
      windowMinutes !== activeEnv.rateLimitWindowMinutes ||
      cooldownEnabled !== activeEnv.cooldownOnHealthCheckFailure ||
      cooldownMinutes !== activeEnv.cooldownMinutes);

  const savedByKey = React.useMemo(
    () => new Map(savedRows.map((r) => [rowKey(r), r])),
    [savedRows]
  );

  const dirtyRows = React.useMemo(
    () =>
      draftRows.filter((draft) => {
        const orig = savedByKey.get(rowKey(draft));
        if (!orig) return true;
        return (
          draft.mode !== orig.mode ||
          draft.minConfidenceScore !== orig.minConfidenceScore ||
          (draft.allowedApproverGroup ?? "") !==
            (orig.allowedApproverGroup ?? "")
        );
      }),
    [draftRows, savedByKey]
  );

  const promotedToAutoHeal = React.useMemo(
    () =>
      dirtyRows.filter((draft) => {
        const orig = savedByKey.get(rowKey(draft));
        return draft.mode === "auto_heal" && orig?.mode !== "auto_heal";
      }),
    [dirtyRows, savedByKey]
  );

  const distinctConnectors = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const row of draftRows) {
      map.set(row.connectorType, row.connectorName);
    }
    return Array.from(map.entries());
  }, [draftRows]);

  const filteredRows = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return draftRows.filter((row) => {
      if (
        connectorFilter !== "all" &&
        row.connectorType !== connectorFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        row.connectorName.toLowerCase().includes(q) ||
        row.label.toLowerCase().includes(q) ||
        row.actionName.toLowerCase().includes(q)
      );
    });
  }, [draftRows, searchQuery, connectorFilter]);

  const updateRow = (
    key: string,
    patch: Partial<
      Pick<
        PolicyMatrixRow,
        "mode" | "minConfidenceScore" | "allowedApproverGroup"
      >
    >
  ) => {
    setDraftRows((prev) =>
      prev.map((row) => (rowKey(row) === key ? { ...row, ...patch } : row))
    );
  };

  const handleSaveLimits = async () => {
    if (!activeEnv) return;
    setSavingLimits(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rateLimitMaxRollbacks: maxRollbacks,
          rateLimitWindowMinutes: windowMinutes,
          cooldownOnHealthCheckFailure: cooldownEnabled,
          cooldownMinutes,
        }),
      });
      const data = (await res.json()) as {
        environment?: typeof activeEnv;
        error?: string;
      };
      if (!res.ok || !data.environment) {
        throw new Error(data.error ?? "Failed to update safety limits");
      }
      updateActiveEnvironmentLocal(data.environment);
      setLimitsSavedTick(true);
      setTimeout(() => setLimitsSavedTick(false), 1800);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to update safety limits"
      );
    } finally {
      setSavingLimits(false);
    }
  };

  const commitSaveMatrix = async () => {
    if (!activeEnv || dirtyRows.length === 0) return;
    setSavingMatrix(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}/policies`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          policies: dirtyRows.map((row) => ({
            connectorType: row.connectorType,
            actionName: row.actionName,
            mode: row.mode,
            minConfidenceScore: row.minConfidenceScore,
            allowedApproverGroup: row.allowedApproverGroup?.trim() || null,
          })),
        }),
      });
      const data = (await res.json()) as {
        policies?: PolicyMatrixRow[];
        error?: string;
      };
      if (!res.ok || !data.policies) {
        throw new Error(data.error ?? "Failed to save policy matrix");
      }
      setSavedRows(data.policies);
      setDraftRows(data.policies);
      setMatrixSavedTick(true);
      setTimeout(() => setMatrixSavedTick(false), 1800);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save policy matrix"
      );
    } finally {
      setSavingMatrix(false);
    }
  };

  const handleSaveMatrixClick = () => {
    if (isProdEnvironment(activeEnv) && promotedToAutoHeal.length > 0) {
      setProdConfirmOpen(true);
      return;
    }
    void commitSaveMatrix();
  };

  if (envLoading) {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-44 w-full rounded-lg" />
        <Skeleton className="h-80 w-full rounded-lg" />
      </div>
    );
  }

  if (!activeEnv) {
    return (
      <div className="mx-auto max-w-6xl rounded-lg border border-zinc-800 bg-zinc-900 p-8 text-center text-xs text-zinc-400">
        Select or create an environment to configure guardrails and policies.
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
          Policies &amp; Guardrails
        </h1>
        <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
          Environment: {activeEnv.name} ({activeEnv.slug})
        </p>
      </div>

      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* Section 1: Circuit Breakers & Safety Limits */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b border-zinc-800 pb-3">
          <CardTitle>Circuit Breakers &amp; Safety Limits</CardTitle>
          <div className="flex items-center gap-2">
            {limitsSavedTick && (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                <Check className="h-3.5 w-3.5" />
                Saved
              </span>
            )}
            <Button
              size="sm"
              disabled={!limitsDirty || savingLimits}
              onClick={() => void handleSaveLimits()}
            >
              {savingLimits ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              Save Limits
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 pt-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* Rate Limit */}
            <div className="rounded-md border border-zinc-800 bg-zinc-950/60 p-4 space-y-2">
              <div className="text-xs font-medium text-zinc-200">
                Automated Rollback Rate Limit
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                <span>Max</span>
                <Input
                  type="number"
                  min={1}
                  max={50}
                  aria-label="Max automated rollbacks"
                  className="w-16 text-center font-mono"
                  value={maxRollbacks}
                  onChange={(e) =>
                    setMaxRollbacks(Math.max(1, Number(e.target.value) || 1))
                  }
                />
                <span>automated rollbacks per service per</span>
                <Input
                  type="number"
                  min={5}
                  max={1440}
                  aria-label="Rate limit window minutes"
                  className="w-20 text-center font-mono"
                  value={windowMinutes}
                  onChange={(e) =>
                    setWindowMinutes(Math.max(5, Number(e.target.value) || 60))
                  }
                />
                <span>minutes.</span>
              </div>
            </div>

            {/* Post-Rollback Cooldown */}
            <div className="rounded-md border border-zinc-800 bg-zinc-950/60 p-4 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-200">
                  Post-Rollback Cooldown
                </span>
                <Switch
                  aria-label="Lock automation if 5-minute health check fails"
                  checked={cooldownEnabled}
                  onCheckedChange={setCooldownEnabled}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                <span>Lock automation if 5-minute health check fails for</span>
                <Input
                  type="number"
                  min={1}
                  max={1440}
                  disabled={!cooldownEnabled}
                  aria-label="Cooldown duration minutes"
                  className="w-20 text-center font-mono"
                  value={cooldownMinutes}
                  onChange={(e) =>
                    setCooldownMinutes(
                      Math.max(1, Number(e.target.value) || 30)
                    )
                  }
                />
                <span>minutes.</span>
              </div>
            </div>
          </div>

          {/* Hard-Blocked Stateful Guardrail Read-Only Callout */}
          <div className="flex items-start gap-2.5 rounded-md border border-zinc-800 bg-zinc-900 px-3.5 py-2.5 text-xs text-zinc-400">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>
              <strong className="font-medium text-zinc-200">
                Engine-level hard block:
              </strong>{" "}
              <code className="font-mono text-zinc-300">stateful === true</code>{" "}
              and{" "}
              <code className="font-mono text-zinc-300">
                reversible === false
              </code>{" "}
              actions (DB migrations, RDS/DynamoDB, IAM, Kafka offset resets,
              Redis <code className="font-mono text-zinc-300">FLUSHDB</code>)
              are permanently blocked from Auto-Heal.
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Section 2: Connector x Action Policy Matrix */}
      <div className="space-y-3">
        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
              <Input
                placeholder="Search connector or action..."
                className="pl-8"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <div className="w-44">
              <Select
                value={connectorFilter}
                onValueChange={setConnectorFilter}
              >
                <SelectTrigger aria-label="Filter by connector">
                  <SelectValue placeholder="All Connectors" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Connectors</SelectItem>
                  {distinctConnectors.map(([type, name]) => (
                    <SelectItem key={type} value={type}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {matrixSavedTick && (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                <Check className="h-3.5 w-3.5" />
                Matrix saved
              </span>
            )}
            {dirtyRows.length > 0 && (
              <span className="font-mono text-[11px] text-amber-400">
                {dirtyRows.length} unsaved{" "}
                {dirtyRows.length === 1 ? "change" : "changes"}
              </span>
            )}
            <Button
              disabled={dirtyRows.length === 0 || savingMatrix}
              onClick={handleSaveMatrixClick}
            >
              {savingMatrix ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              Save Matrix
            </Button>
          </div>
        </div>

        {/* Policy Matrix Table */}
        <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 bg-zinc-950/60 text-[11px] uppercase tracking-wider text-zinc-400">
              <tr>
                <th className="px-4 py-2.5 font-medium">Connector</th>
                <th className="px-4 py-2.5 font-medium">Action</th>
                <th className="w-48 px-4 py-2.5 font-medium">Autonomy Mode</th>
                <th className="w-52 px-4 py-2.5 font-medium">Min Confidence</th>
                <th className="w-44 px-4 py-2.5 font-medium">Approver Group</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/80">
              {loadingMatrix ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={idx} className="h-14">
                    <td colSpan={5} className="px-4 py-3">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : filteredRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-8 text-center text-xs text-zinc-500"
                  >
                    No actions match the current filter.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const key = rowKey(row);
                  const isAutoHeal = row.mode === "auto_heal";
                  const isOneClick = row.mode === "one_click";
                  const orig = savedByKey.get(key);
                  const isDirty =
                    orig &&
                    (row.mode !== orig.mode ||
                      row.minConfidenceScore !== orig.minConfidenceScore ||
                      (row.allowedApproverGroup ?? "") !==
                        (orig.allowedApproverGroup ?? ""));

                  return (
                    <tr
                      key={key}
                      className={cn(
                        "h-14 transition-colors hover:bg-zinc-800/30",
                        isDirty && "bg-amber-500/[0.04]"
                      )}
                    >
                      {/* Connector */}
                      <td className="whitespace-nowrap px-4 py-2.5">
                        <div className="flex items-center gap-2 text-zinc-200">
                          <ConnectorIcon
                            type={row.connectorType}
                            className="h-3.5 w-3.5 text-zinc-400"
                          />
                          <span className="font-medium">
                            {row.connectorName}
                          </span>
                        </div>
                      </td>

                      {/* Action */}
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-zinc-100">
                            {row.label}
                          </span>
                          {row.defaultStateful && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span>
                                  <Badge variant="amber">
                                    <Lock className="h-2.5 w-2.5" />
                                    Stateful
                                  </Badge>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                Hard-blocked: stateful actions cannot auto-heal
                              </TooltipContent>
                            </Tooltip>
                          )}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-500">
                          {row.actionName}
                        </div>
                      </td>

                      {/* Autonomy Mode */}
                      <td className="px-4 py-2.5">
                        <Select
                          value={row.mode}
                          onValueChange={(value) =>
                            updateRow(key, { mode: value as PolicyMode })
                          }
                        >
                          <SelectTrigger
                            aria-label={`Autonomy mode for ${row.actionName}`}
                            className={cn(
                              row.mode === "auto_heal" &&
                                "border-emerald-500/40 text-emerald-300",
                              row.mode === "one_click" &&
                                "border-blue-500/40 text-blue-300"
                            )}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="disabled">Disabled</SelectItem>
                            <SelectItem value="notify_only">
                              Notify Only
                            </SelectItem>
                            <SelectItem value="one_click">
                              1-Click Approve
                            </SelectItem>
                            {row.defaultStateful ? (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <div>
                                    <SelectItem value="auto_heal" disabled>
                                      Auto-Heal (Stateful Locked)
                                    </SelectItem>
                                  </div>
                                </TooltipTrigger>
                                <TooltipContent>
                                  Hard-blocked: stateful actions cannot
                                  auto-heal
                                </TooltipContent>
                              </Tooltip>
                            ) : (
                              <SelectItem value="auto_heal">
                                Auto-Heal
                              </SelectItem>
                            )}
                          </SelectContent>
                        </Select>
                      </td>

                      {/* Min Confidence */}
                      <td className="px-4 py-2.5">
                        <div
                          className={cn(
                            "flex items-center gap-3",
                            !isAutoHeal && "opacity-40"
                          )}
                        >
                          <Slider
                            min={0}
                            max={100}
                            step={1}
                            disabled={!isAutoHeal}
                            aria-label={`Minimum confidence for ${row.actionName}`}
                            value={[row.minConfidenceScore]}
                            onValueChange={([val]) => {
                              if (val !== undefined) {
                                updateRow(key, { minConfidenceScore: val });
                              }
                            }}
                          />
                          <span className="w-9 shrink-0 rounded border border-zinc-800 bg-zinc-950 py-0.5 text-center font-mono text-[11px] text-zinc-200">
                            {row.minConfidenceScore}
                          </span>
                        </div>
                      </td>

                      {/* Approver Group */}
                      <td className="px-4 py-2.5">
                        <Input
                          disabled={!isOneClick}
                          placeholder="S01234567"
                          aria-label={`Slack approver group for ${row.actionName}`}
                          className={cn(
                            "font-mono text-[11px]",
                            !isOneClick && "opacity-40"
                          )}
                          value={row.allowedApproverGroup ?? ""}
                          onChange={(e) =>
                            updateRow(key, {
                              allowedApproverGroup: e.target.value,
                            })
                          }
                        />
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Prod Safety Confirmation Modal */}
      <AlertDialog open={prodConfirmOpen} onOpenChange={setProdConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Promote actions to Auto-Heal in {activeEnv.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The following actions will execute automated rollbacks in
              production without manual approval once confidence and
              circuit-breaker checks pass:
            </AlertDialogDescription>
          </AlertDialogHeader>

          <ul className="space-y-1.5 rounded-md border border-red-500/30 bg-red-950/20 p-3 text-xs">
            {promotedToAutoHeal.map((row) => (
              <li
                key={rowKey(row)}
                className="flex items-center justify-between gap-2"
              >
                <span className="font-medium text-zinc-100">
                  {row.connectorName} — {row.label}
                </span>
                <span className="font-mono text-[11px] text-red-300">
                  {row.actionName} (&ge;{row.minConfidenceScore})
                </span>
              </li>
            ))}
          </ul>

          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">Cancel</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                onClick={() => void commitSaveMatrix()}
              >
                Confirm Prod Promotion
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
