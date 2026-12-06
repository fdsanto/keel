"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  FlaskConical,
  Plug,
  Settings2,
  ShieldCheck,
} from "lucide-react";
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
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  EnvironmentProvider,
  getEnvDotColorClass,
  isProdEnvironment,
  useEnvironment,
} from "./environment-context";
import { ManageEnvironmentsModal } from "./manage-environments-modal";

const NAV_ITEMS = [
  { href: "/", label: "Incident Timeline", icon: Activity },
  { href: "/integrations", label: "Integrations", icon: Plug },
  { href: "/guardrails", label: "Policies & Guardrails", icon: ShieldCheck },
  { href: "/simulator", label: "Simulator", icon: FlaskConical },
] as const;

function ShellFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const {
    environments,
    activeEnv,
    loading,
    error,
    selectEnvironment,
    updateActiveEnvironmentLocal,
  } = useEnvironment();

  const [manageModalOpen, setManageModalOpen] = React.useState(false);
  const [confirmResumeProdOpen, setConfirmResumeProdOpen] =
    React.useState(false);
  const [togglingPause, setTogglingPause] = React.useState(false);

  const isProd = isProdEnvironment(activeEnv);

  const commitAutoHealPaused = async (nextPaused: boolean) => {
    if (!activeEnv) return;
    setTogglingPause(true);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoHealPaused: nextPaused }),
      });
      const data = (await res.json()) as {
        environment?: typeof activeEnv;
      };
      if (res.ok && data.environment) {
        updateActiveEnvironmentLocal(data.environment);
      }
    } finally {
      setTogglingPause(false);
    }
  };

  const handleToggleAutoHeal = (checked: boolean) => {
    // Switch checked = Auto-Heal Active (autoHealPaused === false)
    const nextPaused = !checked;
    if (!nextPaused && isProd) {
      setConfirmResumeProdOpen(true);
      return;
    }
    void commitAutoHealPaused(nextPaused);
  };

  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex min-h-screen bg-zinc-950 text-zinc-100">
        {/* Left Fixed Sidebar (w-60) */}
        <aside className="fixed inset-y-0 left-0 z-30 flex w-60 flex-col border-r border-zinc-800 bg-zinc-950">
          <div className="flex h-14 items-center justify-between border-b border-zinc-800 px-4">
            <Link href="/" className="flex items-center gap-2.5">
              <div className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-900 font-mono text-xs font-bold text-zinc-100">
                K
              </div>
              <span className="text-sm font-semibold tracking-tight text-zinc-100">
                Keel
              </span>
            </Link>
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-zinc-500">
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  activeEnv?.autoHealPaused ? "bg-amber-500" : "bg-emerald-500"
                )}
              />
              v0.1
            </div>
          </div>

          <nav className="flex-1 space-y-1 p-3">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : pathname.startsWith(item.href);

              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-xs font-medium transition-colors",
                    isActive
                      ? "bg-zinc-900 text-zinc-100 border border-zinc-800"
                      : "text-zinc-400 border border-transparent hover:bg-zinc-900/60 hover:text-zinc-200"
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>

          <div className="border-t border-zinc-800 p-3">
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => setManageModalOpen(true)}
            >
              <Settings2 className="h-3.5 w-3.5 text-zinc-400" />
              Manage Environments
            </Button>
          </div>
        </aside>

        {/* Main Column */}
        <div className="flex min-h-screen flex-1 flex-col pl-60">
          {/* Sticky Top Bar (h-14) */}
          <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-zinc-800 bg-zinc-950/95 px-6 backdrop-blur">
            {/* Left — Environment Switcher */}
            <div className="flex items-center gap-3">
              {loading ? (
                <Skeleton className="h-8 w-44" />
              ) : environments.length > 0 && activeEnv ? (
                <Select
                  value={activeEnv.id}
                  onValueChange={selectEnvironment}
                >
                  <SelectTrigger
                    aria-label="Active Environment"
                    className={cn(
                      "w-48 font-medium",
                      isProd &&
                        "border-red-500/40 bg-red-950/20 text-red-100 focus:ring-red-500/50"
                    )}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {environments.map((env) => (
                      <SelectItem key={env.id} value={env.id}>
                        <span className="flex items-center gap-2">
                          <span
                            className={cn(
                              "h-2 w-2 rounded-full",
                              getEnvDotColorClass(env.slug)
                            )}
                          />
                          <span>{env.name}</span>
                          <span className="font-mono text-[10px] text-zinc-500">
                            {env.slug}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setManageModalOpen(true)}
                >
                  Create Environment
                </Button>
              )}

              {activeEnv?.slackChannelId && (
                <span className="hidden font-mono text-[11px] text-zinc-500 md:inline">
                  {activeEnv.slackChannelId}
                </span>
              )}
            </div>

            {/* Right — Global Kill Switch */}
            <div className="flex items-center gap-3">
              {loading ? (
                <Skeleton className="h-7 w-40" />
              ) : activeEnv ? (
                <div className="flex items-center gap-2.5 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5">
                  <span
                    className={cn(
                      "text-xs font-medium",
                      activeEnv.autoHealPaused
                        ? "text-amber-400"
                        : "text-emerald-400"
                    )}
                  >
                    {activeEnv.autoHealPaused
                      ? "Auto-Heal: Paused"
                      : "Auto-Heal: Active"}
                  </span>
                  <Switch
                    aria-label="Pause Auto-Heal"
                    checked={!activeEnv.autoHealPaused}
                    disabled={togglingPause}
                    onCheckedChange={handleToggleAutoHeal}
                    className={cn(
                      activeEnv.autoHealPaused &&
                        "data-[state=unchecked]:bg-amber-500/40"
                    )}
                  />
                </div>
              ) : null}
            </div>
          </header>

          {/* Conditional Paused Banner */}
          {activeEnv?.autoHealPaused && (
            <div className="flex items-center justify-between gap-4 border-b border-amber-500/30 bg-amber-500/10 px-6 py-2.5 text-xs text-amber-200">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  Auto-Heal is PAUSED for{" "}
                  <strong className="font-semibold text-amber-100">
                    {activeEnv.name}
                  </strong>
                  . All automated policies are currently downgraded to Notify
                  Only.
                </span>
              </div>
              <Button
                size="sm"
                variant="amber"
                disabled={togglingPause}
                onClick={() => handleToggleAutoHeal(true)}
              >
                Resume
              </Button>
            </div>
          )}

          {/* Global DB / Load Error Strip */}
          {error && (
            <div className="border-b border-red-500/30 bg-red-500/10 px-6 py-2.5 text-xs text-red-300">
              {error}
            </div>
          )}

          <main className="flex-1 px-6 py-6">{children}</main>
        </div>

        <ManageEnvironmentsModal
          open={manageModalOpen}
          onOpenChange={setManageModalOpen}
        />

        {/* Prod Resume Confirmation Dialog */}
        <AlertDialog
          open={confirmResumeProdOpen}
          onOpenChange={setConfirmResumeProdOpen}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Resume Auto-Heal in {activeEnv?.name ?? "Prod"}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                Policies configured as Auto-Heal will execute rollbacks
                automatically in production when confidence and circuit-breaker
                thresholds are met.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel asChild>
                <Button variant="outline">Cancel</Button>
              </AlertDialogCancel>
              <AlertDialogAction asChild>
                <Button
                  variant="destructive"
                  onClick={() => void commitAutoHealPaused(false)}
                >
                  Resume Auto-Heal
                </Button>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </TooltipProvider>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <EnvironmentProvider>
      <ShellFrame>{children}</ShellFrame>
    </EnvironmentProvider>
  );
}
