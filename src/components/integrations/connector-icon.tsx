import {
  Activity,
  Bell,
  Boxes,
  Cloud,
  Flag,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  Radar,
  Webhook,
  type LucideIcon,
} from "lucide-react";
import type { ConnectorType } from "@/lib/adapters/types";

const CONNECTOR_ICONS: Record<ConnectorType, LucideIcon> = {
  sentry: Radar,
  datadog: Activity,
  aws_sns: Bell,
  launchdarkly: Flag,
  custom_webhook: Webhook,
  github: GitPullRequest,
  argocd: GitBranch,
  k8s_agent: Boxes,
  aws_eventbridge: Cloud,
  slack: MessageSquare,
};

export function ConnectorIcon({
  type,
  className = "h-4 w-4",
}: {
  type: ConnectorType;
  className?: string;
}) {
  const Icon = CONNECTOR_ICONS[type] ?? Webhook;
  return <Icon className={className} />;
}

export function formatRelativeTime(iso: string | null): string {
  if (!iso) return "No events received";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "No events received";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `Last event: ${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Last event: ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `Last event: ${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `Last event: ${diffDay}d ago`;
}
