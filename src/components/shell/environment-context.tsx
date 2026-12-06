"use client";

import * as React from "react";
import type { Environment } from "@/lib/adapters/types";

const STORAGE_KEY = "keel.activeEnvSlug";

interface EnvironmentContextValue {
  environments: Environment[];
  activeEnv: Environment | null;
  loading: boolean;
  error: string | null;
  selectEnvironment: (envId: string) => void;
  refreshEnvironments: () => Promise<void>;
  updateActiveEnvironmentLocal: (updated: Environment) => void;
}

const EnvironmentContext = React.createContext<EnvironmentContextValue | null>(
  null
);

export function getEnvDotColorClass(slug: string): string {
  const normalized = slug.toLowerCase();
  if (normalized === "prod" || normalized === "production") {
    return "bg-red-500";
  }
  if (normalized === "staging" || normalized === "stage") {
    return "bg-amber-500";
  }
  if (normalized === "qa" || normalized === "dev") {
    return "bg-blue-500";
  }
  return "bg-zinc-400";
}

export function isProdEnvironment(env: Environment | null): boolean {
  if (!env) return false;
  const slug = env.slug.toLowerCase();
  return slug === "prod" || slug === "production";
}

export function EnvironmentProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [environments, setEnvironments] = React.useState<Environment[]>([]);
  const [activeEnvId, setActiveEnvId] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const pickInitialEnv = React.useCallback((list: Environment[]): string | null => {
    if (list.length === 0) return null;

    if (typeof window !== "undefined") {
      const urlSlug = new URLSearchParams(window.location.search).get("env");
      if (urlSlug) {
        const matched = list.find((e) => e.slug === urlSlug);
        if (matched) return matched.id;
      }

      const savedSlug = window.localStorage.getItem(STORAGE_KEY);
      if (savedSlug) {
        const matched = list.find((e) => e.slug === savedSlug);
        if (matched) return matched.id;
      }
    }

    const staging = list.find((e) => e.slug === "staging");
    return (staging ?? list[0])?.id ?? null;
  }, []);

  const refreshEnvironments = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/environments", { cache: "no-store" });
      const data = (await res.json()) as {
        environments?: Environment[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to load environments");
      }
      const list = data.environments ?? [];
      setEnvironments(list);
      setActiveEnvId((prev) => {
        if (prev && list.some((e) => e.id === prev)) return prev;
        return pickInitialEnv(list);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load environments");
    } finally {
      setLoading(false);
    }
  }, [pickInitialEnv]);

  React.useEffect(() => {
    void refreshEnvironments();
  }, [refreshEnvironments]);

  const selectEnvironment = React.useCallback(
    (envId: string) => {
      setActiveEnvId(envId);
      const chosen = environments.find((e) => e.id === envId);
      if (chosen && typeof window !== "undefined") {
        window.localStorage.setItem(STORAGE_KEY, chosen.slug);
        const url = new URL(window.location.href);
        url.searchParams.set("env", chosen.slug);
        window.history.replaceState({}, "", url.toString());
      }
    },
    [environments]
  );

  const updateActiveEnvironmentLocal = React.useCallback(
    (updated: Environment) => {
      setEnvironments((prev) =>
        prev.map((e) => (e.id === updated.id ? updated : e))
      );
    },
    []
  );

  const activeEnv = React.useMemo(
    () => environments.find((e) => e.id === activeEnvId) ?? null,
    [environments, activeEnvId]
  );

  const value = React.useMemo<EnvironmentContextValue>(
    () => ({
      environments,
      activeEnv,
      loading,
      error,
      selectEnvironment,
      refreshEnvironments,
      updateActiveEnvironmentLocal,
    }),
    [
      environments,
      activeEnv,
      loading,
      error,
      selectEnvironment,
      refreshEnvironments,
      updateActiveEnvironmentLocal,
    ]
  );

  return (
    <EnvironmentContext.Provider value={value}>
      {children}
    </EnvironmentContext.Provider>
  );
}

export function useEnvironment(): EnvironmentContextValue {
  const ctx = React.useContext(EnvironmentContext);
  if (!ctx) {
    throw new Error("useEnvironment must be used inside EnvironmentProvider");
  }
  return ctx;
}
