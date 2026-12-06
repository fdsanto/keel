"use client";

import * as React from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { CONNECTOR_CATALOG } from "@/lib/adapters/catalog";
import type { WebhookDeliveryStatus } from "@/lib/adapters/types";
import type { WebhookDeliveryItem } from "@/lib/control-plane/types";

interface LiveEventInspectorTabProps {
  environmentId: string;
  initialSourceFilter?: string;
  initialStatusFilter?: WebhookDeliveryStatus | "all";
}

function StatusBadge({ status }: { status: WebhookDeliveryStatus }) {
  switch (status) {
    case "ok":
      return <Badge variant="emerald">200 OK</Badge>;
    case "invalid_hmac":
      return <Badge variant="red">401 Invalid HMAC</Badge>;
    case "duplicate":
      return <Badge variant="neutral">200 Duplicate</Badge>;
    case "error":
      return <Badge variant="amber">400 Error</Badge>;
  }
}

export function LiveEventInspectorTab({
  environmentId,
  initialSourceFilter = "all",
  initialStatusFilter = "all",
}: LiveEventInspectorTabProps) {
  const [deliveries, setDeliveries] = React.useState<WebhookDeliveryItem[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [sourceFilter, setSourceFilter] = React.useState(initialSourceFilter);
  const [typeFilter, setTypeFilter] = React.useState<string>("all");
  const [statusFilter, setStatusFilter] = React.useState<string>(
    initialStatusFilter
  );
  const [expandedId, setExpandedId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setSourceFilter(initialSourceFilter);
  }, [initialSourceFilter]);

  React.useEffect(() => {
    setStatusFilter(initialStatusFilter);
  }, [initialStatusFilter]);

  const loadDeliveries = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (sourceFilter !== "all") params.set("source", sourceFilter);
      if (typeFilter !== "all") params.set("type", typeFilter);
      if (statusFilter !== "all") params.set("status", statusFilter);

      const qs = params.toString();
      const res = await fetch(
        `/api/environments/${environmentId}/deliveries${qs ? `?${qs}` : ""}`,
        { cache: "no-store" }
      );
      const data = (await res.json()) as {
        deliveries?: WebhookDeliveryItem[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Failed to load deliveries");
      setDeliveries(data.deliveries ?? []);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load deliveries"
      );
    } finally {
      setLoading(false);
    }
  }, [environmentId, sourceFilter, typeFilter, statusFilter]);

  React.useEffect(() => {
    void loadDeliveries();
  }, [loadDeliveries]);

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-40">
            <Select value={sourceFilter} onValueChange={setSourceFilter}>
              <SelectTrigger aria-label="Filter by source">
                <SelectValue placeholder="All sources" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Sources</SelectItem>
                {CONNECTOR_CATALOG.map((c) => (
                  <SelectItem key={c.connectorType} value={c.connectorType}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="w-36">
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger aria-label="Filter by event type">
                <SelectValue placeholder="All types" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Types</SelectItem>
                <SelectItem value="symptom">Symptom</SelectItem>
                <SelectItem value="change">Change</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="w-44">
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger aria-label="Filter by status">
                <SelectValue placeholder="All statuses" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Statuses</SelectItem>
                <SelectItem value="ok">200 OK</SelectItem>
                <SelectItem value="invalid_hmac">401 Invalid HMAC</SelectItem>
                <SelectItem value="duplicate">200 Duplicate</SelectItem>
                <SelectItem value="error">400 Error</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <Button
          size="sm"
          variant="outline"
          disabled={loading}
          onClick={() => void loadDeliveries()}
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
          />
          Refresh
        </Button>
      </div>

      {/* Last 50 Incoming Requests Table */}
      <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-zinc-800 bg-zinc-950/60 text-[11px] uppercase tracking-wider text-zinc-400">
            <tr>
              <th className="w-8 px-3 py-2.5" />
              <th className="px-3 py-2.5 font-medium">Timestamp</th>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Source</th>
              <th className="px-3 py-2.5 font-medium">External ID</th>
              <th className="px-3 py-2.5 font-medium">Resolved Service</th>
              <th className="px-3 py-2.5 font-medium">Summary</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/80">
            {loading ? (
              Array.from({ length: 6 }).map((_, idx) => (
                <tr key={idx} className="h-11">
                  <td colSpan={7} className="px-4 py-2.5">
                    <Skeleton className="h-4 w-full" />
                  </td>
                </tr>
              ))
            ) : deliveries.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-4 py-8 text-center text-xs text-zinc-500"
                >
                  No webhook requests recorded for the active filters.
                </td>
              </tr>
            ) : (
              deliveries.map((item) => {
                const isExpanded = expandedId === item.id;
                return (
                  <React.Fragment key={item.id}>
                    <tr
                      onClick={() =>
                        setExpandedId(isExpanded ? null : item.id)
                      }
                      className="h-11 cursor-pointer hover:bg-zinc-800/40 transition-colors"
                    >
                      <td className="px-3 py-2.5 text-zinc-500">
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-zinc-400">
                        {new Date(item.createdAt).toLocaleTimeString()}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <StatusBadge status={item.status} />
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-zinc-200">
                        {item.source}
                      </td>
                      <td className="max-w-[140px] truncate px-3 py-2.5 font-mono text-[11px] text-zinc-400">
                        {item.externalId ?? "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-blue-400">
                        {item.resolvedService ?? "—"}
                      </td>
                      <td className="max-w-[260px] truncate px-3 py-2.5 text-zinc-300">
                        {item.summary ?? "—"}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="bg-zinc-950/90">
                        <td colSpan={7} className="p-4">
                          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                                Raw Payload
                              </div>
                              <pre className="max-h-72 overflow-auto rounded-md border border-zinc-800 bg-zinc-900 p-3 font-mono text-[11px] text-zinc-300">
                                {JSON.stringify(item.rawPayload, null, 2)}
                              </pre>
                            </div>
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                                Normalized Keel Event
                              </div>
                              <pre className="max-h-72 overflow-auto rounded-md border border-zinc-800 bg-zinc-900 p-3 font-mono text-[11px] text-emerald-300">
                                {item.normalizedEvent
                                  ? JSON.stringify(
                                      item.normalizedEvent,
                                      null,
                                      2
                                    )
                                  : "// Not persisted (failed verification or duplicate)"}
                              </pre>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
