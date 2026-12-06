"use client";

import * as React from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  XCircle,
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import type { Environment } from "@/lib/adapters/types";
import type {
  ConnectionTestResult,
  ConnectorSummary,
} from "@/lib/control-plane/types";
import { cn } from "@/lib/utils";
import { ConnectorIcon } from "./connector-icon";

interface ConnectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment: Environment;
  connector: ConnectorSummary | null;
  onSaved: (updated: ConnectorSummary) => void;
}

export function ConnectorDrawer({
  open,
  onOpenChange,
  environment,
  connector,
  onSaved,
}: ConnectorDrawerProps) {
  const [enabled, setEnabled] = React.useState(false);
  const [credentials, setCredentials] = React.useState<Record<string, string>>(
    {}
  );
  const [revealedSecret, setRevealedSecret] = React.useState<string | null>(
    null
  );
  const [secretVisible, setSecretVisible] = React.useState(false);
  const [secretLoading, setSecretLoading] = React.useState(false);
  const [rotateConfirmOpen, setRotateConfirmOpen] = React.useState(false);
  const [copiedField, setCopiedField] = React.useState<
    "url" | "secret" | null
  >(null);

  const [saving, setSaving] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] =
    React.useState<ConnectionTestResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!connector || !open) return;
    setEnabled(connector.configured ? connector.enabled : true);
    setCredentials({});
    setRevealedSecret(null);
    setSecretVisible(false);
    setTestResult(null);
    setError(null);
  }, [connector, open]);

  if (!connector) return null;

  const origin =
    typeof window !== "undefined" ? window.location.origin : "";
  const fullWebhookUrl = connector.webhookPath
    ? `${origin}${connector.webhookPath}`
    : null;

  const envBadgeVariant =
    environment.slug.toLowerCase() === "prod"
      ? "red"
      : environment.slug.toLowerCase() === "staging"
        ? "amber"
        : "blue";

  const copyText = async (value: string, field: "url" | "secret") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // Ignore clipboard failures in restricted contexts
    }
  };

  const fetchSecret = async (action: "reveal" | "rotate") => {
    setSecretLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/environments/${environment.id}/connectors/${connector.connectorType}/secret`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        }
      );
      const data = (await res.json()) as {
        webhookSecret?: string;
        error?: string;
      };
      if (!res.ok || !data.webhookSecret) {
        throw new Error(data.error ?? "Failed to access webhook secret");
      }
      setRevealedSecret(data.webhookSecret);
      setSecretVisible(true);
      return data.webhookSecret;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Secret action failed");
      return null;
    } finally {
      setSecretLoading(false);
    }
  };

  const handleToggleReveal = async () => {
    if (secretVisible) {
      setSecretVisible(false);
      return;
    }
    if (revealedSecret) {
      setSecretVisible(true);
      return;
    }
    await fetchSecret("reveal");
  };

  const handleCopySecret = async () => {
    const secret = revealedSecret ?? (await fetchSecret("reveal"));
    if (secret) {
      await copyText(secret, "secret");
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setTestResult(null);
    try {
      const payloadCreds: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(credentials)) {
        if (v.trim().length > 0) {
          payloadCreds[k] = v.trim();
        }
      }

      const res = await fetch(
        `/api/environments/${environment.id}/connectors/${connector.connectorType}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled,
            credentials: payloadCreds,
          }),
        }
      );
      const data = (await res.json()) as {
        connector?: ConnectorSummary;
        error?: string;
      };
      if (!res.ok || !data.connector) {
        throw new Error(data.error ?? "Failed to save connector");
      }
      setCredentials({});
      onSaved(data.connector);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/environments/${environment.id}/connectors/${connector.connectorType}/test`,
        { method: "POST" }
      );
      const data = (await res.json()) as ConnectionTestResult & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Connection test failed");
      }
      setTestResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connection test failed");
    } finally {
      setTesting(false);
    }
  };

  const savedFieldSet = new Set(connector.configuredCredentialFields);

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent>
          <SheetHeader>
            <div className="flex items-center justify-between pr-8">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-200">
                  <ConnectorIcon type={connector.connectorType} />
                </div>
                <div>
                  <SheetTitle>{connector.name}</SheetTitle>
                  <SheetDescription>{connector.subtitle}</SheetDescription>
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between pt-2">
              <Badge variant={envBadgeVariant}>
                Scoped to: {environment.name}
              </Badge>
              <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                <span>{enabled ? "Enabled" : "Disabled"}</span>
                <Switch checked={enabled} onCheckedChange={setEnabled} />
              </label>
            </div>
          </SheetHeader>

          <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
            {error && (
              <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                {error}
              </div>
            )}

            {/* Webhook Ingestion Block */}
            {connector.webhookBased && fullWebhookUrl && (
              <section className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Webhook Ingestion
                </h4>

                <div className="space-y-1.5">
                  <label className="block text-xs text-zinc-300">
                    Endpoint URL
                  </label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      readOnly
                      value={fullWebhookUrl}
                      className="font-mono text-[11px] text-zinc-300"
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      aria-label="Copy endpoint URL"
                      onClick={() => void copyText(fullWebhookUrl, "url")}
                    >
                      {copiedField === "url" ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs text-zinc-300">
                    HMAC Secret
                  </label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      readOnly
                      type={secretVisible ? "text" : "password"}
                      value={
                        secretVisible && revealedSecret
                          ? revealedSecret
                          : connector.hasWebhookSecret || revealedSecret
                            ? "••••••••••••••••••••••••••••••••"
                            : ""
                      }
                      placeholder="Generated on save or reveal"
                      className="font-mono text-[11px]"
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      disabled={secretLoading}
                      aria-label={secretVisible ? "Hide secret" : "Reveal secret"}
                      onClick={() => void handleToggleReveal()}
                    >
                      {secretVisible ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      disabled={secretLoading}
                      aria-label="Copy HMAC secret"
                      onClick={() => void handleCopySecret()}
                    >
                      {copiedField === "secret" ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  </div>
                  <div className="flex justify-end pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={secretLoading}
                      onClick={() => setRotateConfirmOpen(true)}
                    >
                      <RefreshCw className="h-3 w-3" />
                      Rotate Secret
                    </Button>
                  </div>
                </div>
              </section>
            )}

            {/* Credentials Block */}
            {connector.credentialFields.length > 0 && (
              <section className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Credentials
                </h4>
                <div className="space-y-3">
                  {connector.credentialFields.map((field) => {
                    const isSaved = savedFieldSet.has(field.key);
                    return (
                      <div key={field.key} className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <label className="text-xs text-zinc-300">
                            {field.label}
                            {field.required && (
                              <span className="ml-1 text-red-400">*</span>
                            )}
                          </label>
                          {isSaved && (
                            <span className="font-mono text-[10px] text-emerald-400">
                              Saved
                            </span>
                          )}
                        </div>
                        <Input
                          type={field.secret ? "password" : "text"}
                          className="font-mono text-xs"
                          value={credentials[field.key] ?? ""}
                          placeholder={
                            isSaved ? "••••••••" : field.placeholder
                          }
                          onChange={(e) =>
                            setCredentials((prev) => ({
                              ...prev,
                              [field.key]: e.target.value,
                            }))
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Connection Test Output */}
            {testResult && (
              <div
                className={cn(
                  "space-y-2 rounded-lg border p-3.5 text-xs",
                  testResult.ok
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-200"
                )}
              >
                <div className="font-medium">{testResult.message}</div>
                <ul className="space-y-1">
                  {testResult.checks.map((check) => (
                    <li
                      key={check.label}
                      className="flex items-center gap-2 text-[11px]"
                    >
                      {check.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
                      )}
                      <span className="text-zinc-200">{check.label}:</span>
                      <span className="text-zinc-400">{check.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <SheetFooter>
            <Button
              type="button"
              variant="outline"
              disabled={testing || saving}
              onClick={() => void handleTestConnection()}
            >
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Test Connection
            </Button>
            <Button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save Changes
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <AlertDialog open={rotateConfirmOpen} onOpenChange={setRotateConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Rotate {connector.name} HMAC Secret?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Existing webhook signatures using the current secret will fail
              with 401 immediately until you update the secret in{" "}
              {connector.name}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">Cancel</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                onClick={() => void fetchSecret("rotate")}
              >
                Rotate Secret
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
