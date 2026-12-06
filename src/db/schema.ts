import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  CHANGE_TYPES,
  CONNECTOR_TYPES,
  HEALTH_CHECK_STATUSES,
  INCIDENT_STATUSES,
  POLICY_MODES,
  ROLLBACK_EXECUTION_STATUSES,
  SEVERITIES,
  VERIFICATION_STATUSES,
  WEBHOOK_DELIVERY_STATUSES,
  type RankedSuspect,
} from "@/lib/adapters/types";

export const connectorTypeEnum = pgEnum("connector_type", CONNECTOR_TYPES);
export const policyModeEnum = pgEnum("policy_mode", POLICY_MODES);
export const changeTypeEnum = pgEnum("change_type", CHANGE_TYPES);
export const severityEnum = pgEnum("severity", SEVERITIES);
export const incidentStatusEnum = pgEnum("incident_status", INCIDENT_STATUSES);
export const verificationStatusEnum = pgEnum(
  "verification_status",
  VERIFICATION_STATUSES
);
export const webhookDeliveryStatusEnum = pgEnum(
  "webhook_delivery_status",
  WEBHOOK_DELIVERY_STATUSES
);
export const rollbackExecutionStatusEnum = pgEnum(
  "rollback_execution_status",
  ROLLBACK_EXECUTION_STATUSES
);
export const healthCheckStatusEnum = pgEnum(
  "health_check_status",
  HEALTH_CHECK_STATUSES
);

export interface EncryptedCredentialsEnvelope {
  ciphertext: string;
  keyVersion: number;
}

/**
 * Environment — Hard Isolation Boundary.
 * Every webhook, credential, ServiceAlias, policy, event, and incident is scoped here.
 */
export const environments = pgTable("environments", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  slackChannelId: text("slack_channel_id"),
  autoHealPaused: boolean("auto_heal_paused").notNull().default(false),
  rateLimitMaxRollbacks: integer("rate_limit_max_rollbacks").notNull().default(2),
  rateLimitWindowMinutes: integer("rate_limit_window_minutes").notNull().default(60),
  cooldownOnHealthCheckFailure: boolean("cooldown_on_health_check_failure")
    .notNull()
    .default(true),
  cooldownMinutes: integer("cooldown_minutes").notNull().default(30),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * ConnectorConfig — Per-Environment Credentials & HMAC Secrets.
 */
export const connectorConfigs = pgTable(
  "connector_configs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    connectorType: connectorTypeEnum("connector_type").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    /** AES-256-GCM encrypted per-environment HMAC webhook secret */
    webhookSecret: text("webhook_secret").notNull(),
    /** AES-256-GCM encrypted JSONB envelope for vendor API tokens/keys */
    credentials: jsonb("credentials")
      .$type<EncryptedCredentialsEnvelope | Record<string, never>>()
      .notNull()
      .default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("connector_configs_env_type_uidx").on(
      table.environmentId,
      table.connectorType
    ),
  ]
);

/**
 * ServiceAlias — Entity Resolution across mismatched vendor service names.
 */
export const serviceAliases = pgTable(
  "service_aliases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    externalName: text("external_name").notNull(),
    canonicalService: text("canonical_service").notNull(),
  },
  (table) => [
    uniqueIndex("service_aliases_env_source_ext_uidx").on(
      table.environmentId,
      table.source,
      table.externalName
    ),
  ]
);

/**
 * ActionPolicy — Environment x Connector x Action Autonomy Matrix.
 * Defaults to `notify_only`.
 */
export const actionPolicies = pgTable(
  "action_policies",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    connectorType: connectorTypeEnum("connector_type").notNull(),
    actionName: text("action_name").notNull(),
    mode: policyModeEnum("mode").notNull().default("notify_only"),
    minConfidenceScore: integer("min_confidence_score").notNull().default(80),
    allowedApproverGroup: text("allowed_approver_group"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("action_policies_env_connector_action_uidx").on(
      table.environmentId,
      table.connectorType,
      table.actionName
    ),
  ]
);

/**
 * ChangeEvent — Normalized change events (flags, tenant settings, code, deploys, infra).
 */
export const changeEvents = pgTable(
  "change_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    source: text("source").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull(),
    service: text("service").notNull(),
    tenantId: text("tenant_id"),
    changeType: changeTypeEnum("change_type").notNull(),
    summary: text("summary").notNull(),
    diff: jsonb("diff").$type<Record<string, unknown>>().notNull().default({}),
    reversible: boolean("reversible").notNull().default(false),
    stateful: boolean("stateful").notNull().default(false),
    rollbackAction: text("rollback_action"),
    rollbackPayload: jsonb("rollback_payload").$type<Record<
      string,
      unknown
    > | null>(),
  },
  (table) => [
    uniqueIndex("change_events_env_source_ext_uidx").on(
      table.environmentId,
      table.source,
      table.externalId
    ),
    index("change_events_env_timestamp_idx").on(
      table.environmentId,
      table.timestamp
    ),
  ]
);

/**
 * SymptomEvent — Normalized errors, monitors, and CloudWatch/SNS alarms.
 */
export const symptomEvents = pgTable(
  "symptom_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    source: text("source").notNull(),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull(),
    severity: severityEnum("severity").notNull(),
    service: text("service").notNull(),
    tenantId: text("tenant_id"),
    title: text("title").notNull(),
    errorRate: doublePrecision("error_rate"),
    rawUrl: text("raw_url"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (table) => [
    uniqueIndex("symptom_events_env_source_ext_uidx").on(
      table.environmentId,
      table.source,
      table.externalId
    ),
    index("symptom_events_env_timestamp_idx").on(
      table.environmentId,
      table.timestamp
    ),
  ]
);

/**
 * Incident — Correlated symptom with ranked suspects, verification state, and remediation linkage.
 */
export const incidents = pgTable(
  "incidents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    symptomEventId: uuid("symptom_event_id")
      .notNull()
      .references(() => symptomEvents.id, { onDelete: "cascade" }),
    status: incidentStatusEnum("status").notNull().default("open"),
    rankedSuspects: jsonb("ranked_suspects")
      .$type<RankedSuspect[]>()
      .notNull()
      .default([]),
    verificationStatus: verificationStatusEnum("verification_status")
      .notNull()
      .default("skipped"),
    slackThreadTs: text("slack_thread_ts"),
    executedRollbackId: uuid("executed_rollback_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("incidents_env_created_idx").on(table.environmentId, table.createdAt),
  ]
);

/**
 * RollbackExecution — Audit log of every attempted remediation and its 5-min health check.
 */
export const rollbackExecutions = pgTable(
  "rollback_executions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    incidentId: uuid("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    changeEventId: uuid("change_event_id")
      .notNull()
      .references(() => changeEvents.id, { onDelete: "cascade" }),
    connectorType: connectorTypeEnum("connector_type").notNull(),
    actionName: text("action_name").notNull(),
    modeUsed: policyModeEnum("mode_used").notNull(),
    triggeredBy: text("triggered_by").notNull(),
    status: rollbackExecutionStatusEnum("status").notNull().default("pending"),
    message: text("message"),
    externalUrl: text("external_url"),
    healthCheckStatus: healthCheckStatusEnum("health_check_status")
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
  },
  (table) => [
    index("rollback_executions_env_created_idx").on(
      table.environmentId,
      table.createdAt
    ),
    index("rollback_executions_incident_idx").on(table.incidentId),
  ]
);

/**
 * WebhookDeliveryLog — Powers Live Event Inspector and 15-min HMAC failure Auth Error alerts.
 */
export const webhookDeliveryLogs = pgTable(
  "webhook_delivery_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    eventType: text("event_type"), // 'symptom' | 'change' | null
    status: webhookDeliveryStatusEnum("status").notNull(),
    httpStatus: integer("http_status").notNull(),
    externalId: text("external_id"),
    resolvedService: text("resolved_service"),
    summary: text("summary"),
    rawPayload: jsonb("raw_payload").$type<unknown>(),
    normalizedEvent: jsonb("normalized_event").$type<Record<
      string,
      unknown
    > | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("webhook_delivery_logs_env_created_idx").on(
      table.environmentId,
      table.createdAt
    ),
    index("webhook_delivery_logs_auth_error_idx").on(
      table.environmentId,
      table.source,
      table.status,
      table.createdAt
    ),
  ]
);

export type EnvironmentRow = typeof environments.$inferSelect;
export type NewEnvironmentRow = typeof environments.$inferInsert;
export type ConnectorConfigRow = typeof connectorConfigs.$inferSelect;
export type ServiceAliasRow = typeof serviceAliases.$inferSelect;
export type ActionPolicyRow = typeof actionPolicies.$inferSelect;
export type ChangeEventRow = typeof changeEvents.$inferSelect;
export type SymptomEventRow = typeof symptomEvents.$inferSelect;
export type IncidentRow = typeof incidents.$inferSelect;
export type RollbackExecutionRow = typeof rollbackExecutions.$inferSelect;
export type WebhookDeliveryLogRow = typeof webhookDeliveryLogs.$inferSelect;
