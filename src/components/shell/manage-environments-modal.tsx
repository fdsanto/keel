"use client";

import * as React from "react";
import { Plus, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  getEnvDotColorClass,
  useEnvironment,
} from "./environment-context";

interface ManageEnvironmentsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ManageEnvironmentsModal({
  open,
  onOpenChange,
}: ManageEnvironmentsModalProps) {
  const {
    environments,
    refreshEnvironments,
    selectEnvironment,
    updateActiveEnvironmentLocal,
  } = useEnvironment();

  const [newName, setNewName] = React.useState("");
  const [newSlug, setNewSlug] = React.useState("");
  const [newSlack, setNewSlack] = React.useState("");
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editName, setEditName] = React.useState("");
  const [editSlug, setEditSlug] = React.useState("");
  const [editSlack, setEditSlack] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const handleNameChange = (value: string) => {
    setNewName(value);
    if (!newSlug || newSlug === slugify(newName)) {
      setNewSlug(slugify(value));
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/environments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newName,
          slug: newSlug,
          slackChannelId: newSlack.trim() || null,
        }),
      });
      const data = (await res.json()) as {
        environment?: { id: string };
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to create environment");
      }
      setNewName("");
      setNewSlug("");
      setNewSlack("");
      await refreshEnvironments();
      if (data.environment?.id) {
        selectEnvironment(data.environment.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create");
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (envId: string) => {
    const env = environments.find((e) => e.id === envId);
    if (!env) return;
    setEditingId(env.id);
    setEditName(env.name);
    setEditSlug(env.slug);
    setEditSlack(env.slackChannelId ?? "");
    setError(null);
  };

  const handleUpdate = async (envId: string) => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${envId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editName,
          slug: editSlug,
          slackChannelId: editSlack.trim() || null,
        }),
      });
      const data = (await res.json()) as {
        environment?: Parameters<typeof updateActiveEnvironmentLocal>[0];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to update environment");
      }
      if (data.environment) {
        updateActiveEnvironmentLocal(data.environment);
      }
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Manage Environments</DialogTitle>
        </DialogHeader>

        {error && (
          <div className="mb-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {error}
          </div>
        )}

        <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
          {environments.length === 0 ? (
            <p className="rounded-md border border-zinc-800 bg-zinc-900/50 p-4 text-center text-xs text-zinc-400">
              No environments yet. Create one below.
            </p>
          ) : (
            environments.map((env) => {
              const isEditing = editingId === env.id;
              return (
                <div
                  key={env.id}
                  className="rounded-md border border-zinc-800 bg-zinc-900 p-3"
                >
                  {isEditing ? (
                    <div className="space-y-2.5">
                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-zinc-400">
                            Name
                          </label>
                          <Input
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-zinc-400">
                            Slug
                          </label>
                          <Input
                            className="font-mono"
                            value={editSlug}
                            onChange={(e) => setEditSlug(e.target.value)}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-zinc-400">
                            Slack Channel
                          </label>
                          <Input
                            className="font-mono"
                            placeholder="#prod-incidents"
                            value={editSlack}
                            onChange={(e) => setEditSlack(e.target.value)}
                          />
                        </div>
                      </div>
                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditingId(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          disabled={submitting}
                          onClick={() => void handleUpdate(env.id)}
                        >
                          <Save className="h-3.5 w-3.5" />
                          Save
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${getEnvDotColorClass(env.slug)}`}
                          />
                          <span className="text-xs font-medium text-zinc-100">
                            {env.name}
                          </span>
                          <span className="font-mono text-[11px] text-zinc-500">
                            /{env.slug}
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-zinc-400">
                          {env.slackChannelId ?? "No Slack channel set"}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => startEdit(env.id)}
                      >
                        Edit
                      </Button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <form
          onSubmit={handleCreate}
          className="mt-4 space-y-3 border-t border-zinc-800 pt-4"
        >
          <div className="text-xs font-medium text-zinc-200">
            New Environment
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                Name
              </label>
              <Input
                required
                placeholder="Staging"
                value={newName}
                onChange={(e) => handleNameChange(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                Slug
              </label>
              <Input
                required
                className="font-mono"
                placeholder="staging"
                value={newSlug}
                onChange={(e) => setNewSlug(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                Slack Channel
              </label>
              <Input
                className="font-mono"
                placeholder="#keel-staging"
                value={newSlack}
                onChange={(e) => setNewSlack(e.target.value)}
              />
            </div>
          </div>
          <div className="flex justify-end">
            <Button
              type="submit"
              disabled={submitting || !newName.trim() || !newSlug.trim()}
            >
              <Plus className="h-3.5 w-3.5" />
              Create Environment
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
