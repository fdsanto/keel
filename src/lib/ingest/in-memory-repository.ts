import crypto from "node:crypto";
import type {
  ActionPolicy,
  ChangeEvent,
  ConnectorType,
  Environment,
  Incident,
  RankedSuspect,
  SymptomEvent,
  VerificationStatus,
} from "@/lib/adapters/types";
import type {
  CreateRollbackExecutionInput,
  KeelRepository,
  RollbackExecutionRecord,
  StoredConnectorConfig,
  WebhookDeliveryLogInput,
} from "./repository";

/**
 * Hermetic in-memory KeelRepository matching DrizzleKeelRepository's exact
 * unique constraints and environment isolation semantics for fast Vitest suites.
 */
export class InMemoryKeelRepository implements KeelRepository {
  readonly environments = new Map<string, Environment>();
  readonly connectorConfigs: StoredConnectorConfig[] = [];
  readonly serviceAliases: Array<{
    environmentId: string;
    source: string;
    externalName: string;
    canonicalService: string;
  }> = [];
  readonly actionPolicies: ActionPolicy[] = [];
  readonly symptomEvents: SymptomEvent[] = [];
  readonly changeEvents: ChangeEvent[] = [];
  readonly incidents: Incident[] = [];
  readonly rollbackExecutions: RollbackExecutionRecord[] = [];
  readonly deliveryLogs: Array<
    WebhookDeliveryLogInput & { id: string; createdAt: string }
  > = [];

  addEnvironment(env: Environment): void {
    this.environments.set(env.id, env);
  }

  addConnectorConfig(config: StoredConnectorConfig): void {
    const idx = this.connectorConfigs.findIndex(
      (c) =>
        c.environmentId === config.environmentId &&
        c.connectorType === config.connectorType
    );
    if (idx >= 0) {
      this.connectorConfigs[idx] = config;
    } else {
      this.connectorConfigs.push(config);
    }
  }

  addServiceAlias(alias: {
    environmentId: string;
    source: string;
    externalName: string;
    canonicalService: string;
  }): void {
    this.serviceAliases.push(alias);
  }

  addActionPolicy(policy: ActionPolicy): void {
    const idx = this.actionPolicies.findIndex(
      (p) =>
        p.environmentId === policy.environmentId &&
        p.connectorType === policy.connectorType &&
        p.actionName === policy.actionName
    );
    if (idx >= 0) {
      this.actionPolicies[idx] = policy;
    } else {
      this.actionPolicies.push(policy);
    }
  }

  async findEnvironmentBySlug(slug: string): Promise<Environment | null> {
    for (const env of this.environments.values()) {
      if (env.slug === slug) return env;
    }
    return null;
  }

  async findEnvironmentById(
    environmentId: string
  ): Promise<Environment | null> {
    return this.environments.get(environmentId) ?? null;
  }

  async findConnectorConfig(
    environmentId: string,
    connectorType: ConnectorType
  ): Promise<StoredConnectorConfig | null> {
    return (
      this.connectorConfigs.find(
        (c) =>
          c.environmentId === environmentId &&
          c.connectorType === connectorType
      ) ?? null
    );
  }

  async resolveServiceAlias(
    environmentId: string,
    source: string,
    externalName: string
  ): Promise<string> {
    const match = this.serviceAliases.find(
      (a) =>
        a.environmentId === environmentId &&
        a.source === source &&
        a.externalName === externalName
    );
    return match?.canonicalService ?? externalName;
  }

  async insertSymptomEvent(
    event: Omit<SymptomEvent, "id">
  ): Promise<{ inserted: boolean; event: SymptomEvent | null }> {
    const exists = this.symptomEvents.some(
      (e) =>
        e.environmentId === event.environmentId &&
        e.source === event.source &&
        e.externalId === event.externalId
    );
    if (exists) {
      return { inserted: false, event: null };
    }
    const created: SymptomEvent = { id: crypto.randomUUID(), ...event };
    this.symptomEvents.push(created);
    return { inserted: true, event: created };
  }

  async insertChangeEvent(
    event: Omit<ChangeEvent, "id">
  ): Promise<{ inserted: boolean; event: ChangeEvent | null }> {
    const exists = this.changeEvents.some(
      (e) =>
        e.environmentId === event.environmentId &&
        e.source === event.source &&
        e.externalId === event.externalId
    );
    if (exists) {
      return { inserted: false, event: null };
    }
    const created: ChangeEvent = { id: crypto.randomUUID(), ...event };
    this.changeEvents.push(created);
    return { inserted: true, event: created };
  }

  async logWebhookDelivery(entry: WebhookDeliveryLogInput): Promise<void> {
    this.deliveryLogs.push({
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      ...entry,
    });
  }

  async findRecentChangeEvents(
    environmentId: string,
    fromIso: string,
    toIso: string
  ): Promise<ChangeEvent[]> {
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    return this.changeEvents.filter((c) => {
      if (c.environmentId !== environmentId) return false;
      const ms = Date.parse(c.timestamp);
      return ms >= fromMs && ms <= toMs;
    });
  }

  async findChangeEventById(
    environmentId: string,
    changeEventId: string
  ): Promise<ChangeEvent | null> {
    return (
      this.changeEvents.find(
        (c) => c.environmentId === environmentId && c.id === changeEventId
      ) ?? null
    );
  }

  async findActionPolicy(
    environmentId: string,
    connectorType: ConnectorType,
    actionName: string
  ): Promise<ActionPolicy | null> {
    return (
      this.actionPolicies.find(
        (p) =>
          p.environmentId === environmentId &&
          p.connectorType === connectorType &&
          p.actionName === actionName
      ) ?? null
    );
  }

  async createIncident(input: {
    environmentId: string;
    symptomEventId: string;
    rankedSuspects: RankedSuspect[];
    verificationStatus?: VerificationStatus;
  }): Promise<Incident> {
    const incident: Incident = {
      id: crypto.randomUUID(),
      environmentId: input.environmentId,
      symptomEventId: input.symptomEventId,
      status: "open",
      rankedSuspects: input.rankedSuspects,
      verificationStatus: input.verificationStatus ?? "skipped",
      slackThreadTs: null,
      executedRollbackId: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    this.incidents.push(incident);
    return incident;
  }

  async findIncidentById(
    environmentId: string,
    incidentId: string
  ): Promise<Incident | null> {
    return (
      this.incidents.find(
        (i) => i.environmentId === environmentId && i.id === incidentId
      ) ?? null
    );
  }

  async updateIncident(
    environmentId: string,
    incidentId: string,
    patch: Partial<
      Pick<
        Incident,
        | "status"
        | "executedRollbackId"
        | "resolvedAt"
        | "slackThreadTs"
        | "verificationStatus"
      >
    >
  ): Promise<Incident | null> {
    const found = this.incidents.find(
      (i) => i.environmentId === environmentId && i.id === incidentId
    );
    if (!found) return null;
    Object.assign(found, patch);
    return found;
  }

  async createRollbackExecution(
    input: CreateRollbackExecutionInput
  ): Promise<RollbackExecutionRecord> {
    const record: RollbackExecutionRecord = {
      id: crypto.randomUUID(),
      environmentId: input.environmentId,
      incidentId: input.incidentId,
      changeEventId: input.changeEventId,
      connectorType: input.connectorType,
      actionName: input.actionName,
      modeUsed: input.modeUsed,
      triggeredBy: input.triggeredBy,
      status: input.status ?? "pending",
      message: input.message ?? null,
      externalUrl: input.externalUrl ?? null,
      healthCheckStatus: "pending",
      createdAt: new Date().toISOString(),
      verifiedAt: null,
    };
    this.rollbackExecutions.push(record);
    return record;
  }

  async findRollbackExecutionById(
    environmentId: string,
    rollbackExecutionId: string
  ): Promise<RollbackExecutionRecord | null> {
    return (
      this.rollbackExecutions.find(
        (r) =>
          r.environmentId === environmentId && r.id === rollbackExecutionId
      ) ?? null
    );
  }

  async updateRollbackExecution(
    environmentId: string,
    rollbackExecutionId: string,
    patch: Partial<
      Pick<
        RollbackExecutionRecord,
        "status" | "message" | "externalUrl" | "healthCheckStatus" | "verifiedAt"
      >
    >
  ): Promise<RollbackExecutionRecord | null> {
    const found = this.rollbackExecutions.find(
      (r) => r.environmentId === environmentId && r.id === rollbackExecutionId
    );
    if (!found) return null;
    Object.assign(found, patch);
    return found;
  }

  async hasNewSevereSymptomSince(
    environmentId: string,
    service: string,
    sinceIso: string
  ): Promise<boolean> {
    const sinceMs = Date.parse(sinceIso);
    return this.symptomEvents.some(
      (s) =>
        s.environmentId === environmentId &&
        s.service === service &&
        (s.severity === "p0" || s.severity === "p1") &&
        Date.parse(s.timestamp) > sinceMs
    );
  }
}
