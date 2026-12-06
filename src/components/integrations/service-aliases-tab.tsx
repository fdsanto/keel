"use client";

import * as React from "react";
import { ArrowRight, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { CONNECTOR_CATALOG } from "@/lib/adapters/catalog";
import type { ServiceAliasItem } from "@/lib/control-plane/types";

interface ServiceAliasesTabProps {
  environmentId: string;
}

export function ServiceAliasesTab({ environmentId }: ServiceAliasesTabProps) {
  const [aliases, setAliases] = React.useState<ServiceAliasItem[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [source, setSource] = React.useState<string>("sentry");
  const [externalName, setExternalName] = React.useState("");
  const [canonicalService, setCanonicalService] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadAliases = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${environmentId}/aliases`, {
        cache: "no-store",
      });
      const data = (await res.json()) as {
        aliases?: ServiceAliasItem[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Failed to load aliases");
      setAliases(data.aliases ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load aliases");
    } finally {
      setLoading(false);
    }
  }, [environmentId]);

  React.useEffect(() => {
    void loadAliases();
  }, [loadAliases]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!externalName.trim() || !canonicalService.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${environmentId}/aliases`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source,
          externalName: externalName.trim(),
          canonicalService: canonicalService.trim(),
        }),
      });
      const data = (await res.json()) as {
        alias?: ServiceAliasItem;
        error?: string;
      };
      if (!res.ok || !data.alias) {
        throw new Error(data.error ?? "Failed to create alias");
      }
      setAliases((prev) => [...prev, data.alias!]);
      setExternalName("");
      setCanonicalService("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create alias");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (aliasId: string) => {
    setError(null);
    try {
      const res = await fetch(
        `/api/environments/${environmentId}/aliases/${aliasId}`,
        { method: "DELETE" }
      );
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error ?? "Failed to delete alias");
      }
      setAliases((prev) => prev.filter((a) => a.id !== aliasId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete alias");
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* Inline Creation Bar */}
      <form
        onSubmit={handleAdd}
        className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 p-3"
      >
        <div className="w-40">
          <Select value={source} onValueChange={setSource}>
            <SelectTrigger aria-label="Alias source">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CONNECTOR_CATALOG.filter((c) => c.connectorType !== "slack").map(
                (c) => (
                  <SelectItem key={c.connectorType} value={c.connectorType}>
                    {c.name}
                  </SelectItem>
                )
              )}
            </SelectContent>
          </Select>
        </div>

        <Input
          className="min-w-[180px] flex-1 font-mono"
          placeholder="checkout-prod"
          aria-label="External name"
          value={externalName}
          onChange={(e) => setExternalName(e.target.value)}
        />

        <ArrowRight className="h-4 w-4 shrink-0 text-zinc-500" />

        <Input
          className="min-w-[180px] flex-1 font-mono"
          placeholder="checkout"
          aria-label="Canonical service"
          value={canonicalService}
          onChange={(e) => setCanonicalService(e.target.value)}
        />

        <Button
          type="submit"
          disabled={
            submitting || !externalName.trim() || !canonicalService.trim()
          }
        >
          <Plus className="h-3.5 w-3.5" />
          Add Alias
        </Button>
      </form>

      {/* Data Table */}
      <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-zinc-800 bg-zinc-950/60 text-[11px] uppercase tracking-wider text-zinc-400">
            <tr>
              <th className="px-4 py-2.5 font-medium">Source</th>
              <th className="px-4 py-2.5 font-medium">External Name</th>
              <th className="px-4 py-2.5 font-medium">Canonical Service</th>
              <th className="px-4 py-2.5 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/80">
            {loading ? (
              Array.from({ length: 4 }).map((_, idx) => (
                <tr key={idx} className="h-11">
                  <td className="px-4 py-2.5">
                    <Skeleton className="h-4 w-24" />
                  </td>
                  <td className="px-4 py-2.5">
                    <Skeleton className="h-4 w-36" />
                  </td>
                  <td className="px-4 py-2.5">
                    <Skeleton className="h-4 w-28" />
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <Skeleton className="ml-auto h-6 w-14" />
                  </td>
                </tr>
              ))
            ) : aliases.length === 0 ? (
              <tr>
                <td
                  colSpan={4}
                  className="px-4 py-8 text-center text-xs text-zinc-500"
                >
                  No service aliases in this environment. Add one above to map
                  vendor service names to a canonical service.
                </td>
              </tr>
            ) : (
              aliases.map((alias) => (
                <tr
                  key={alias.id}
                  className="h-11 hover:bg-zinc-800/30 transition-colors"
                >
                  <td className="px-4 py-2.5 font-mono text-zinc-300">
                    {alias.source}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-zinc-100">
                    {alias.externalName}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-blue-400">
                    {alias.canonicalService}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-zinc-400 hover:text-red-400"
                      onClick={() => void handleDelete(alias.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
