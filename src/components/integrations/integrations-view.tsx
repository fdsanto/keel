"use client";

import * as React from "react";
import { AlertCircle, ArrowRight, CheckCircle2 } from "lucide-react";
import { useEnvironment } from "@/components/shell/environment-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type {
  ConnectorCategory,
  ConnectorType,
  WebhookDeliveryStatus,
} from "@/lib/adapters/types";
import type {
  ConnectorStatus,
  ConnectorSummary,
} from "@/lib/control-plane/types";
import { ConnectorDrawer } from "./connector-drawer";
import { ConnectorIcon, formatRelativeTime } from "./connector-icon";
import { LiveEventInspectorTab } from "./live-event-inspector-tab";
import { ServiceAliasesTab } from "./service-aliases-tab";

const CATEGORY_SECTIONS: ReadonlyArray<{
  key: ConnectorCategory;
  title: string;
}> = [
  { key: "symptom_source", title: "Symptom Sources" },
  { key: "flags_config", title: "Flags & Config" },
  { key: "code_deploys_cloud", title: "Code, Deploys & Cloud" },
  { key: "action_ui", title: "Action UI" },
];

function ConnectorStatusBadge({ status }: { status: ConnectorStatus }) {
  switch (status) {
    case "connected":
      return <Badge variant="emerald">Connected</Badge>;
    case "auth_error":
      return <Badge variant="red">Auth Error</Badge>;
    case "disabled":
      return <Badge variant="neutral">Disabled</Badge>;
    case "not_configured":
      return <Badge variant="neutral">Not Configured</Badge>;
  }
}

export function IntegrationsView() {
  const { activeEnv, loading: envLoading } = useEnvironment();
  const [activeTab, setActiveTab] = React.useState<string>("connectors");
  const [connectors, setConnectors] = React.useState<ConnectorSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [selectedConnectorType, setSelectedConnectorType] =
    React.useState<ConnectorType | null>(null);
  const [inspectorSource, setInspectorSource] = React.useState<string>("all");
  const [inspectorStatus, setInspectorStatus] = React.useState<
    WebhookDeliveryStatus | "all"
  >("all");

  const loadConnectors = React.useCallback(async () => {
    if (!activeEnv) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/environments/${activeEnv.id}/connectors`, {
        cache: "no-store",
      });
      const data = (await res.json()) as {
        connectors?: ConnectorSummary[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Failed to load connectors");
      setConnectors(data.connectors ?? []);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load connectors"
      );
    } finally {
      setLoading(false);
    }
  }, [activeEnv]);

  React.useEffect(() => {
    setSelectedConnectorType(null);
    void loadConnectors();
  }, [loadConnectors]);

  const selectedConnector = React.useMemo(
    () =>
      connectors.find((c) => c.connectorType === selectedConnectorType) ?? null,
    [connectors, selectedConnectorType]
  );

  const enabledCount = connectors.filter((c) => c.enabled).length;
  const hasSymptomEnabled = connectors.some(
    (c) => c.category === "symptom_source" && c.enabled
  );
  const hasChangeEnabled = connectors.some(
    (c) =>
      (c.category === "flags_config" || c.category === "code_deploys_cloud") &&
      c.enabled
  );
  const hasSlackChannel = Boolean(activeEnv?.slackChannelId);

  const inspectAuthErrors = (connectorType: ConnectorType) => {
    setInspectorSource(connectorType);
    setInspectorStatus("invalid_hmac");
    setActiveTab("inspector");
  };

  if (envLoading) {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <Skeleton className="h-8 w-52" />
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <Skeleton key={idx} className="h-36 w-full" />
          ))}
        </div>
      </div>
    );
  }

  if (!activeEnv) {
    return (
      <div className="mx-auto max-w-6xl rounded-lg border border-zinc-800 bg-zinc-900 p-8 text-center text-xs text-zinc-400">
        Select or create an environment to configure integrations.
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
            Integrations
          </h1>
          <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
            Environment: {activeEnv.name} ({activeEnv.slug})
          </p>
        </div>
      </div>

      {/* Empty Environment 3-step onboarding checklist */}
      {!loading && enabledCount === 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-blue-500/30 bg-blue-500/10 px-4 py-3 text-xs text-blue-100">
          <button
            type="button"
            onClick={() => setSelectedConnectorType("sentry")}
            className="inline-flex items-center gap-1.5 font-medium hover:underline cursor-pointer"
          >
            {hasSymptomEnabled ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <span className="font-mono text-blue-300">1.</span>
            )}
            Connect a Symptom Source (Sentry)
          </button>
          <ArrowRight className="h-3.5 w-3.5 text-blue-400" />
          <button
            type="button"
            onClick={() => setSelectedConnectorType("launchdarkly")}
            className="inline-flex items-center gap-1.5 font-medium hover:underline cursor-pointer"
          >
            {hasChangeEnabled ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <span className="font-mono text-blue-300">2.</span>
            )}
            Connect a Change Source (LaunchDarkly)
          </button>
          <ArrowRight className="h-3.5 w-3.5 text-blue-400" />
          <button
            type="button"
            onClick={() => setSelectedConnectorType("slack")}
            className="inline-flex items-center gap-1.5 font-medium hover:underline cursor-pointer"
          >
            {hasSlackChannel ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <span className="font-mono text-blue-300">3.</span>
            )}
            Set Slack Channel
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="connectors">Connectors</TabsTrigger>
          <TabsTrigger value="aliases">Service Aliases</TabsTrigger>
          <TabsTrigger value="inspector">Live Event Inspector</TabsTrigger>
        </TabsList>

        {/* Tab A: Connectors */}
        <TabsContent value="connectors" className="space-y-8">
          {loading ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 9 }).map((_, idx) => (
                <Skeleton key={idx} className="h-[146px] w-full rounded-lg" />
              ))}
            </div>
          ) : (
            CATEGORY_SECTIONS.map((section) => {
              const items = connectors.filter(
                (c) => c.category === section.key
              );
              return (
                <section key={section.key} className="space-y-3">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    {section.title}
                  </h2>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                    {items.map((connector) => (
                      <Card
                        key={connector.connectorType}
                        className="flex h-[146px] flex-col justify-between transition-colors hover:border-zinc-700"
                      >
                        <CardContent className="flex h-full flex-col justify-between p-4">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-start gap-2.5 min-w-0">
                              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-200">
                                <ConnectorIcon type={connector.connectorType} />
                              </div>
                              <div className="min-w-0">
                                <div className="truncate text-sm font-medium text-zinc-100">
                                  {connector.name}
                                </div>
                                <div className="line-clamp-1 text-[11px] text-zinc-400">
                                  {connector.subtitle}
                                </div>
                              </div>
                            </div>
                            <ConnectorStatusBadge status={connector.status} />
                          </div>

                          <div className="flex items-center justify-between gap-2 pt-3">
                            <div className="min-w-0">
                              {connector.status === "auth_error" ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    inspectAuthErrors(connector.connectorType)
                                  }
                                  className="inline-flex items-center gap-1 text-[11px] text-red-400 hover:underline cursor-pointer"
                                >
                                  <AlertCircle className="h-3 w-3 shrink-0" />
                                  {connector.recentAuthErrorCount} HMAC errors
                                  — Inspect
                                </button>
                              ) : (
                                <span className="block truncate font-mono text-[11px] text-zinc-500">
                                  {formatRelativeTime(connector.lastEventAt)}
                                </span>
                              )}
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setSelectedConnectorType(
                                  connector.connectorType
                                )
                              }
                            >
                              Configure
                            </Button>
                          </div>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </TabsContent>

        {/* Tab B: Service Aliases */}
        <TabsContent value="aliases">
          <ServiceAliasesTab environmentId={activeEnv.id} />
        </TabsContent>

        {/* Tab C: Live Event Inspector */}
        <TabsContent value="inspector">
          <LiveEventInspectorTab
            environmentId={activeEnv.id}
            initialSourceFilter={inspectorSource}
            initialStatusFilter={inspectorStatus}
          />
        </TabsContent>
      </Tabs>

      <ConnectorDrawer
        open={selectedConnector !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedConnectorType(null);
        }}
        environment={activeEnv}
        connector={selectedConnector}
        onSaved={(updated) => {
          setConnectors((prev) =>
            prev.map((c) =>
              c.connectorType === updated.connectorType ? updated : c
            )
          );
        }}
      />
    </div>
  );
}
