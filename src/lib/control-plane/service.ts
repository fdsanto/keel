import type { EncryptedCredentialsEnvelope } from "@/db/schema";
import {
  CONNECTOR_CATALOG,
  getConnectorCatalogEntry,
  isActionDefaultStateful,
  listAllCatalogActions,
} from "@/lib/adapters/catalog";
import {
  CONNECTOR_TYPES,
  POLICY_MODES,
  type ConnectorType,
  type Environment,
} from "@/lib/adapters/types";
import {
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  generateWebhookSecret,
} from "@/lib/crypto";
import type { StoredConnectorConfig } from "@/lib/ingest/repository";
import type {
  ControlPlaneStore,
  CreateEnvironmentInput,
  UpdateEnvironmentInput,
} from "./store";
import {
  ControlPlaneError,
  type ConnectionTestResult,
  type ConnectorStatus,
  type ConnectorSummary,
  type DeliveryFilter,
  type PolicyMatrixRow,
  type PolicyUpdateItem,
  type ServiceAliasItem,
  type WebhookDeliveryItem,
} from "./types";

const AUTH_ERROR_WINDOW_MINUTES = 15;
const AUTH_ERROR_THRESHOLD = 3;
export const MASKED_CREDENTIAL_PLACEHOLDER = "••••••••";

function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value);
}

function buildWebhookPath(
  envSlug: string,
  connectorType: ConnectorType
): string | null {
  const entry = getConnectorCatalogEntry(connectorType);
  if (!entry || !entry.webhookBased) return null;
  if (entry.webhookPathKind === "custom_v1") {
    return `/api/v1/${envSlug}/events`;
  }
  if (entry.webhookPathKind === "slack") {
    return `/api/webhooks/slack`;
  }
  return `/api/webhooks/${envSlug}/${connectorType}`;
}

export class ControlPlaneService {
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly encryptionKey?: string
  ) {}

  private async requireEnvironment(envId: string): Promise<Environment> {
    const env = await this.store.findEnvironmentById(envId);
    if (!env) {
      throw new ControlPlaneError(404, `Environment "${envId}" not found`);
    }
    return env;
  }

  private extractConfiguredCredentialFields(
    config: StoredConnectorConfig | undefined
  ): string[] {
    if (
      !config ||
      !("ciphertext" in config.credentials) ||
      typeof config.credentials.ciphertext !== "string"
    ) {
      return [];
    }
    try {
      const parsed = decryptJson(
        config.credentials.ciphertext,
        this.encryptionKey
      );
      return Object.entries(parsed)
        .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
        .map(([k]) => k);
    } catch {
      return [];
    }
  }

  private toConnectorSummary(
    env: Environment,
    connectorType: ConnectorType,
    config: StoredConnectorConfig | undefined,
    stats: { lastEventAt: string | null; recentAuthErrorCount: number }
  ): ConnectorSummary {
    const entry = getConnectorCatalogEntry(connectorType);
    if (!entry) {
      throw new ControlPlaneError(404, `Unknown connector "${connectorType}"`);
    }

    let status: ConnectorStatus;
    if (!config) {
      status = "not_configured";
    } else if (!config.enabled) {
      status = "disabled";
    } else if (stats.recentAuthErrorCount >= AUTH_ERROR_THRESHOLD) {
      status = "auth_error";
    } else {
      status = "connected";
    }

    return {
      connectorType: entry.connectorType,
      name: entry.name,
      subtitle: entry.subtitle,
      category: entry.category,
      webhookBased: entry.webhookBased,
      webhookPath: buildWebhookPath(env.slug, entry.connectorType),
      enabled: config?.enabled ?? false,
      configured: Boolean(config),
      status,
      lastEventAt: stats.lastEventAt,
      recentAuthErrorCount: stats.recentAuthErrorCount,
      hasWebhookSecret: Boolean(config?.webhookSecretEncrypted),
      configuredCredentialFields:
        this.extractConfiguredCredentialFields(config),
      credentialFields: entry.credentialFields,
      updatedAt: config?.updatedAt ?? null,
    };
  }

  async listEnvironments(): Promise<Environment[]> {
    return this.store.listEnvironments();
  }

  async createEnvironment(input: CreateEnvironmentInput): Promise<Environment> {
    const slug = input.slug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]?$/.test(slug)) {
      throw new ControlPlaneError(
        400,
        "Environment slug must be lowercase alphanumeric with optional hyphens"
      );
    }
    return this.store.createEnvironment({
      name: input.name.trim(),
      slug,
      slackChannelId: input.slackChannelId?.trim() || null,
    });
  }

  async updateEnvironment(
    envId: string,
    patch: UpdateEnvironmentInput
  ): Promise<Environment> {
    await this.requireEnvironment(envId);

    if (patch.slug !== undefined) {
      const normalized = patch.slug.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]?$/.test(normalized)) {
        throw new ControlPlaneError(
          400,
          "Environment slug must be lowercase alphanumeric with optional hyphens"
        );
      }
      patch = { ...patch, slug: normalized };
    }

    if (
      patch.rateLimitMaxRollbacks !== undefined &&
      (!Number.isInteger(patch.rateLimitMaxRollbacks) ||
        patch.rateLimitMaxRollbacks < 1 ||
        patch.rateLimitMaxRollbacks > 50)
    ) {
      throw new ControlPlaneError(
        400,
        "rateLimitMaxRollbacks must be an integer between 1 and 50"
      );
    }

    if (
      patch.rateLimitWindowMinutes !== undefined &&
      (!Number.isInteger(patch.rateLimitWindowMinutes) ||
        patch.rateLimitWindowMinutes < 5 ||
        patch.rateLimitWindowMinutes > 1440)
    ) {
      throw new ControlPlaneError(
        400,
        "rateLimitWindowMinutes must be an integer between 5 and 1440"
      );
    }

    if (
      patch.cooldownMinutes !== undefined &&
      (!Number.isInteger(patch.cooldownMinutes) ||
        patch.cooldownMinutes < 1 ||
        patch.cooldownMinutes > 1440)
    ) {
      throw new ControlPlaneError(
        400,
        "cooldownMinutes must be an integer between 1 and 1440"
      );
    }

    const updated = await this.store.updateEnvironment(envId, patch);
    if (!updated) {
      throw new ControlPlaneError(404, `Environment "${envId}" not found`);
    }
    return updated;
  }

  async listConnectors(
    envId: string,
    nowMs: number = Date.now()
  ): Promise<ConnectorSummary[]> {
    const env = await this.requireEnvironment(envId);
    const [configs, statsMap] = await Promise.all([
      this.store.listConnectorConfigs(envId),
      this.store.getConnectorDeliveryStats(
        envId,
        new Date(nowMs - AUTH_ERROR_WINDOW_MINUTES * 60_000).toISOString()
      ),
    ]);

    const configByType = new Map(configs.map((c) => [c.connectorType, c]));

    return CONNECTOR_CATALOG.map((entry) =>
      this.toConnectorSummary(
        env,
        entry.connectorType,
        configByType.get(entry.connectorType),
        statsMap.get(entry.connectorType) ?? {
          lastEventAt: null,
          recentAuthErrorCount: 0,
        }
      )
    );
  }

  async saveConnectorConfig(
    envId: string,
    connectorParam: string,
    input: {
      enabled?: boolean;
      credentials?: Record<string, string | null | undefined>;
    },
    nowMs: number = Date.now()
  ): Promise<ConnectorSummary> {
    if (!isConnectorType(connectorParam)) {
      throw new ControlPlaneError(404, `Unknown connector "${connectorParam}"`);
    }
    const connectorType: ConnectorType = connectorParam;
    const env = await this.requireEnvironment(envId);
    const existing = await this.store.findConnectorConfig(envId, connectorType);

    let mergedCredentials: Record<string, unknown> = {};
    if (
      existing &&
      "ciphertext" in existing.credentials &&
      typeof existing.credentials.ciphertext === "string"
    ) {
      try {
        mergedCredentials = decryptJson(
          existing.credentials.ciphertext,
          this.encryptionKey
        );
      } catch {
        mergedCredentials = {};
      }
    }

    if (input.credentials) {
      for (const [key, rawVal] of Object.entries(input.credentials)) {
        if (rawVal === undefined) continue;
        if (rawVal === null) {
          delete mergedCredentials[key];
          continue;
        }
        const trimmed = rawVal.trim();
        if (
          trimmed.length === 0 ||
          trimmed === MASKED_CREDENTIAL_PLACEHOLDER
        ) {
          // Blank or unchanged mask keeps the existing stored credential intact
          continue;
        }
        mergedCredentials[key] = trimmed;
      }
    }

    const webhookSecretEncrypted =
      existing?.webhookSecretEncrypted ??
      encryptSecret(generateWebhookSecret(), this.encryptionKey);

    const credentialsEnvelope:
      | EncryptedCredentialsEnvelope
      | Record<string, never> =
      Object.keys(mergedCredentials).length > 0
        ? {
            ciphertext: encryptJson(mergedCredentials, this.encryptionKey),
            keyVersion: 1,
          }
        : {};

    const saved = await this.store.upsertConnectorConfig(envId, connectorType, {
      enabled: input.enabled ?? existing?.enabled ?? true,
      webhookSecretEncrypted,
      credentials: credentialsEnvelope,
    });

    const statsMap = await this.store.getConnectorDeliveryStats(
      envId,
      new Date(nowMs - AUTH_ERROR_WINDOW_MINUTES * 60_000).toISOString()
    );

    return this.toConnectorSummary(
      env,
      connectorType,
      saved,
      statsMap.get(connectorType) ?? {
        lastEventAt: null,
        recentAuthErrorCount: 0,
      }
    );
  }

  async manageWebhookSecret(
    envId: string,
    connectorParam: string,
    action: "reveal" | "rotate"
  ): Promise<{ webhookSecret: string; rotated: boolean }> {
    if (!isConnectorType(connectorParam)) {
      throw new ControlPlaneError(404, `Unknown connector "${connectorParam}"`);
    }
    const connectorType: ConnectorType = connectorParam;
    await this.requireEnvironment(envId);

    const existing = await this.store.findConnectorConfig(envId, connectorType);

    if (action === "reveal" && existing?.webhookSecretEncrypted) {
      return {
        webhookSecret: decryptSecret(
          existing.webhookSecretEncrypted,
          this.encryptionKey
        ),
        rotated: false,
      };
    }

    const freshSecret = generateWebhookSecret();
    await this.store.upsertConnectorConfig(envId, connectorType, {
      enabled: existing?.enabled ?? false,
      webhookSecretEncrypted: encryptSecret(freshSecret, this.encryptionKey),
      credentials: existing?.credentials ?? {},
    });

    return {
      webhookSecret: freshSecret,
      rotated: action === "rotate",
    };
  }

  async testConnectorConnection(
    envId: string,
    connectorParam: string
  ): Promise<ConnectionTestResult> {
    if (!isConnectorType(connectorParam)) {
      throw new ControlPlaneError(404, `Unknown connector "${connectorParam}"`);
    }
    const connectorType: ConnectorType = connectorParam;
    const env = await this.requireEnvironment(envId);
    const entry = getConnectorCatalogEntry(connectorType)!;
    const existing = await this.store.findConnectorConfig(envId, connectorType);

    const checks: ConnectionTestResult["checks"] = [];

    if (!existing) {
      checks.push({
        label: "Connector configuration",
        ok: false,
        detail: `Not configured in ${env.name} yet`,
      });
      return {
        ok: false,
        message: "Save connector configuration before testing",
        checks,
      };
    }

    checks.push({
      label: "Webhook HMAC secret",
      ok: Boolean(existing.webhookSecretEncrypted),
      detail: existing.webhookSecretEncrypted
        ? "Encrypted secret present"
        : "Missing webhook secret",
    });

    const configuredFields = new Set(
      this.extractConfiguredCredentialFields(existing)
    );
    for (const field of entry.credentialFields) {
      if (!field.required) continue;
      const present = configuredFields.has(field.key);
      checks.push({
        label: field.label,
        ok: present,
        detail: present ? "Saved (encrypted)" : "Missing required field",
      });
    }

    if (connectorType === "slack") {
      checks.push({
        label: "Environment Slack Channel",
        ok: Boolean(env.slackChannelId),
        detail: env.slackChannelId
          ? `Target channel: ${env.slackChannelId}`
          : "No Slack channel set on environment",
      });
    }

    const allOk = checks.every((c) => c.ok);
    return {
      ok: allOk,
      message: allOk
        ? `${entry.name} configuration verified for ${env.name}`
        : `${entry.name} is missing required settings`,
      checks,
    };
  }

  async listServiceAliases(envId: string): Promise<ServiceAliasItem[]> {
    await this.requireEnvironment(envId);
    return this.store.listServiceAliases(envId);
  }

  async createServiceAlias(
    envId: string,
    input: { source: string; externalName: string; canonicalService: string }
  ): Promise<ServiceAliasItem> {
    await this.requireEnvironment(envId);
    const source = input.source.trim();
    const externalName = input.externalName.trim();
    const canonicalService = input.canonicalService.trim();

    if (!source || !externalName || !canonicalService) {
      throw new ControlPlaneError(
        400,
        "source, externalName, and canonicalService are required"
      );
    }

    return this.store.createServiceAlias({
      environmentId: envId,
      source,
      externalName,
      canonicalService,
    });
  }

  async deleteServiceAlias(envId: string, aliasId: string): Promise<void> {
    await this.requireEnvironment(envId);
    const deleted = await this.store.deleteServiceAlias(envId, aliasId);
    if (!deleted) {
      throw new ControlPlaneError(404, "Service alias not found");
    }
  }

  async listWebhookDeliveries(
    envId: string,
    filters: DeliveryFilter
  ): Promise<WebhookDeliveryItem[]> {
    await this.requireEnvironment(envId);
    return this.store.listWebhookDeliveries(envId, filters);
  }

  async listPolicyMatrix(envId: string): Promise<PolicyMatrixRow[]> {
    await this.requireEnvironment(envId);
    const stored = await this.store.listActionPolicies(envId);
    const storedMap = new Map(
      stored.map((p) => [`${p.connectorType}:${p.actionName}`, p])
    );

    return listAllCatalogActions().map((item) => {
      const existing = storedMap.get(
        `${item.connectorType}:${item.action.actionName}`
      );
      return {
        connectorType: item.connectorType,
        connectorName: item.connectorName,
        actionName: item.action.actionName,
        label: item.action.label,
        defaultStateful: item.action.defaultStateful,
        mode: existing?.mode ?? "notify_only",
        minConfidenceScore: existing?.minConfidenceScore ?? 80,
        allowedApproverGroup: existing?.allowedApproverGroup ?? null,
        updatedAt: existing?.updatedAt ?? null,
      };
    });
  }

  async savePolicies(
    envId: string,
    updates: PolicyUpdateItem[]
  ): Promise<PolicyMatrixRow[]> {
    await this.requireEnvironment(envId);

    for (const item of updates) {
      if (!isConnectorType(item.connectorType)) {
        throw new ControlPlaneError(
          400,
          `Invalid connectorType "${item.connectorType}"`
        );
      }
      if (!(POLICY_MODES as readonly string[]).includes(item.mode)) {
        throw new ControlPlaneError(400, `Invalid policy mode "${item.mode}"`);
      }
      if (
        !Number.isInteger(item.minConfidenceScore) ||
        item.minConfidenceScore < 0 ||
        item.minConfidenceScore > 100
      ) {
        throw new ControlPlaneError(
          400,
          `minConfidenceScore must be an integer between 0 and 100`
        );
      }

      // Hard server-side guardrail backing up the disabled UI dropdown:
      if (
        item.mode === "auto_heal" &&
        isActionDefaultStateful(item.connectorType, item.actionName)
      ) {
        throw new ControlPlaneError(
          400,
          `Hard-blocked: stateful action "${item.connectorType}/${item.actionName}" cannot be set to auto_heal`
        );
      }
    }

    await this.store.upsertActionPolicies(
      envId,
      updates.map((item) => ({
        ...item,
        allowedApproverGroup: item.allowedApproverGroup?.trim() || null,
      }))
    );

    return this.listPolicyMatrix(envId);
  }
}
