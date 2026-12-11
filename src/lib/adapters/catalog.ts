import type {
  ActionDefinition,
  ConnectorCategory,
  ConnectorType,
} from "./types";

export interface CredentialFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  required: boolean;
}

export interface ConnectorCatalogEntry {
  connectorType: ConnectorType;
  name: string;
  subtitle: string;
  category: ConnectorCategory;
  webhookBased: boolean;
  webhookPathKind: "connector" | "custom_v1" | "slack" | null;
  supportedActions: ActionDefinition[];
  credentialFields: CredentialFieldSpec[];
}

export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = [
  {
    connectorType: "sentry",
    name: "Sentry",
    subtitle: "Error & issue spike alerts",
    category: "symptom_source",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [],
    credentialFields: [
      {
        key: "authToken",
        label: "Auth Token (Optional, for health checks)",
        placeholder: "sntrys_...",
        secret: true,
        required: false,
      },
      {
        key: "organizationSlug",
        label: "Organization Slug",
        placeholder: "acme-org",
        secret: false,
        required: false,
      },
    ],
  },
  {
    connectorType: "datadog",
    name: "Datadog",
    subtitle: "Monitor & metric alert webhooks",
    category: "symptom_source",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [],
    credentialFields: [
      {
        key: "apiKey",
        label: "Datadog API Key",
        placeholder: "dd_api_...",
        secret: true,
        required: false,
      },
      {
        key: "appKey",
        label: "Datadog App Key",
        placeholder: "dd_app_...",
        secret: true,
        required: false,
      },
    ],
  },
  {
    connectorType: "aws_sns",
    name: "AWS SNS",
    subtitle: "CloudWatch alarms (SQS DLQ, Lambda, ECS, RDS, MSK)",
    category: "symptom_source",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [],
    credentialFields: [
      {
        key: "region",
        label: "AWS Region",
        placeholder: "us-east-1",
        secret: false,
        required: false,
      },
    ],
  },
  {
    connectorType: "launchdarkly",
    name: "LaunchDarkly",
    subtitle: "Feature flag audit webhooks & instant kill",
    category: "flags_config",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [
      {
        actionName: "toggle_flag_off",
        label: "Toggle Flag Off",
        defaultStateful: false,
      },
    ],
    credentialFields: [
      {
        key: "apiKey",
        label: "LaunchDarkly API Access Token",
        placeholder: "api-...",
        secret: true,
        required: true,
      },
      {
        key: "projectKey",
        label: "Project Key",
        placeholder: "default",
        secret: false,
        required: true,
      },
      {
        key: "environmentKey",
        label: "LD Environment Key",
        placeholder: "production",
        secret: false,
        required: true,
      },
      {
        key: "apiBaseUrl",
        label: "API Base URL (Optional, for local emulator)",
        placeholder: "https://app.launchdarkly.com",
        secret: false,
        required: false,
      },
    ],
  },
  {
    connectorType: "custom_webhook",
    name: "Custom Webhooks",
    subtitle: "Signed tenant settings & app config events",
    category: "flags_config",
    webhookBased: true,
    webhookPathKind: "custom_v1",
    supportedActions: [
      {
        actionName: "revert_tenant_setting",
        label: "Revert Tenant Setting",
        defaultStateful: false,
      },
    ],
    credentialFields: [
      {
        key: "outboundSigningSecret",
        label: "Outbound Rollback HMAC Secret (Optional)",
        placeholder: "whsec_...",
        secret: true,
        required: false,
      },
    ],
  },
  {
    connectorType: "github",
    name: "GitHub",
    subtitle: "Merged PRs, deployments & async Revert PRs",
    category: "code_deploys_cloud",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [
      {
        actionName: "create_revert_pr",
        label: "Create Revert PR",
        defaultStateful: false,
      },
    ],
    credentialFields: [
      {
        key: "token",
        label: "GitHub PAT / App Token",
        placeholder: "ghp_...",
        secret: true,
        required: true,
      },
      {
        key: "owner",
        label: "Repository Owner",
        placeholder: "acme-corp",
        secret: false,
        required: true,
      },
      {
        key: "repo",
        label: "Repository Name",
        placeholder: "web-app",
        secret: false,
        required: true,
      },
    ],
  },
  {
    connectorType: "argocd",
    name: "ArgoCD",
    subtitle: "GitOps sync events & revision rollbacks",
    category: "code_deploys_cloud",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [
      {
        actionName: "argocd_rollback",
        label: "ArgoCD Rollback",
        defaultStateful: false,
      },
    ],
    credentialFields: [
      {
        key: "serverUrl",
        label: "ArgoCD Server URL",
        placeholder: "https://argocd.internal",
        secret: false,
        required: true,
      },
      {
        key: "authToken",
        label: "ArgoCD API Token",
        placeholder: "eyJhbGci...",
        secret: true,
        required: true,
      },
    ],
  },
  {
    connectorType: "k8s_agent",
    name: "Kubernetes Agent",
    subtitle: "Cluster rollout undo & CrashLoopBackOff events",
    category: "code_deploys_cloud",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [
      {
        actionName: "rollout_undo",
        label: "K8s Rollout Undo",
        defaultStateful: false,
      },
      {
        actionName: "reset_kafka_offsets",
        label: "Reset Kafka Consumer Offsets",
        defaultStateful: true,
      },
      {
        actionName: "flush_redis_db",
        label: "Redis FLUSHDB",
        defaultStateful: true,
      },
    ],
    credentialFields: [
      {
        key: "clusterEndpoint",
        label: "Cluster API Endpoint",
        placeholder: "https://k8s.internal:6443",
        secret: false,
        required: true,
      },
      {
        key: "bearerToken",
        label: "Service Account Token",
        placeholder: "eyJhbGci...",
        secret: true,
        required: true,
      },
    ],
  },
  {
    connectorType: "aws_eventbridge",
    name: "AWS EventBridge",
    subtitle: "CloudTrail deploys, Lambda/ECS rollbacks & SQS DLQ redrive",
    category: "code_deploys_cloud",
    webhookBased: true,
    webhookPathKind: "connector",
    supportedActions: [
      {
        actionName: "revert_lambda_alias",
        label: "Revert Lambda Alias",
        defaultStateful: false,
      },
      {
        actionName: "revert_ecs_task",
        label: "Revert ECS Task Definition",
        defaultStateful: false,
      },
      {
        actionName: "redrive_dlq",
        label: "Redrive SQS DLQ",
        defaultStateful: false,
      },
      {
        actionName: "modify_stateful_infra",
        label: "Modify RDS / DynamoDB / IAM",
        defaultStateful: true,
      },
    ],
    credentialFields: [
      {
        key: "region",
        label: "AWS Region",
        placeholder: "us-east-1",
        secret: false,
        required: true,
      },
      {
        key: "accessKeyId",
        label: "AWS Access Key ID",
        placeholder: "AKIA...",
        secret: true,
        required: true,
      },
      {
        key: "secretAccessKey",
        label: "AWS Secret Access Key",
        placeholder: "••••••••",
        secret: true,
        required: true,
      },
      {
        key: "endpointUrl",
        label: "Endpoint URL (Optional, for LocalStack / local AWS)",
        placeholder: "http://localhost:4566",
        secret: false,
        required: false,
      },
    ],
  },
  {
    connectorType: "slack",
    name: "Slack",
    subtitle: "Notify, 1-Click Approve & audit thread cards",
    category: "action_ui",
    webhookBased: true,
    webhookPathKind: "slack",
    supportedActions: [],
    credentialFields: [
      {
        key: "botToken",
        label: "Slack Bot Token",
        placeholder: "xoxb-...",
        secret: true,
        required: true,
      },
      {
        key: "signingSecret",
        label: "Slack Signing Secret",
        placeholder: "••••••••",
        secret: true,
        required: true,
      },
    ],
  },
] as const;

const CATALOG_BY_TYPE = new Map<ConnectorType, ConnectorCatalogEntry>(
  CONNECTOR_CATALOG.map((entry) => [entry.connectorType, entry])
);

const ACTION_LOOKUP = new Map<string, ActionDefinition>();
for (const entry of CONNECTOR_CATALOG) {
  for (const action of entry.supportedActions) {
    ACTION_LOOKUP.set(`${entry.connectorType}:${action.actionName}`, action);
  }
}

export function getConnectorCatalogEntry(
  connectorType: ConnectorType
): ConnectorCatalogEntry | undefined {
  return CATALOG_BY_TYPE.get(connectorType);
}

export function getActionDefinition(
  connectorType: ConnectorType | string,
  actionName: string
): ActionDefinition | undefined {
  return ACTION_LOOKUP.get(`${connectorType}:${actionName}`);
}

export function isActionDefaultStateful(
  connectorType: ConnectorType | string,
  actionName: string | null | undefined
): boolean {
  if (!actionName) return false;
  return getActionDefinition(connectorType, actionName)?.defaultStateful ?? false;
}

export interface CatalogActionRow {
  connectorType: ConnectorType;
  connectorName: string;
  action: ActionDefinition;
}

export function listAllCatalogActions(): CatalogActionRow[] {
  const rows: CatalogActionRow[] = [];
  for (const entry of CONNECTOR_CATALOG) {
    for (const action of entry.supportedActions) {
      rows.push({
        connectorType: entry.connectorType,
        connectorName: entry.name,
        action,
      });
    }
  }
  return rows;
}
