import { WebhookPayloadError } from "@/lib/adapters/errors";
import type { AdapterRegistry } from "@/lib/adapters/registry";
import type { SlackNotifier } from "@/lib/adapters/slack";
import {
  CONNECTOR_TYPES,
  type ConnectorType,
  type WebhookDeliveryStatus,
} from "@/lib/adapters/types";
import { decryptSecret } from "@/lib/crypto";
import type { GuardrailStore } from "@/lib/engine/guardrail-store";
import {
  handleSevereSymptom,
  type OrchestrationResult,
} from "@/lib/engine/orchestrator";
import type { KeelRepository } from "@/lib/ingest/repository";
import type { HealthCheckScheduler } from "@/lib/queue/health-check";

export interface IngestWebhookInput {
  envSlug: string;
  connectorParam: string;
  rawBody: string;
  headers: Headers;
}

export interface IngestWebhookDeps {
  repository: KeelRepository;
  registry: AdapterRegistry;
  guardrailStore: GuardrailStore;
  healthCheckScheduler: HealthCheckScheduler;
  slackNotifier?: SlackNotifier;
  encryptionKey?: string;
  nowMs?: number;
  healthCheckDelayMs?: number;
}

export interface IngestWebhookResponse {
  httpStatus: number;
  body: {
    status: WebhookDeliveryStatus | "not_found" | "forbidden";
    idempotent?: boolean;
    eventType?: "symptom" | "change";
    eventId?: string;
    externalId?: string;
    resolvedService?: string;
    incidentId?: string;
    incidentStatus?: string;
    effectivePolicyMode?: string;
    rollbackExecuted?: boolean;
    rollbackSuccess?: boolean;
    healthCheckJobId?: string | null;
    error?: string;
    details?: unknown;
  };
}

function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value);
}

function safeParseRawPayload(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    return { rawText: rawBody.slice(0, 4096) };
  }
}

/**
 * Vendor-blind webhook ingestion pipeline:
 * 1. Resolves target environment & enabled per-env ConnectorConfig
 * 2. Verifies per-environment HMAC signature over raw body bytes
 * 3. Parses & normalizes payload via the registered in-process adapter
 * 4. Resolves mismatched vendor service names via ServiceAlias
 * 5. Persists idempotently via (environmentId, source, externalId)
 * 6. Records WebhookDeliveryLog for Live Event Inspector & Auth Error alerts
 * 7. Triggers correlation + policy + optional auto-heal for P0/P1 SymptomEvents
 */
export async function ingestWebhook(
  input: IngestWebhookInput,
  deps: IngestWebhookDeps
): Promise<IngestWebhookResponse> {
  const { envSlug, connectorParam, rawBody, headers } = input;

  if (!isConnectorType(connectorParam)) {
    return {
      httpStatus: 404,
      body: {
        status: "not_found",
        error: `Unknown connector "${connectorParam}"`,
      },
    };
  }
  const connectorType: ConnectorType = connectorParam;

  const environment = await deps.repository.findEnvironmentBySlug(envSlug);
  if (!environment) {
    return {
      httpStatus: 404,
      body: {
        status: "not_found",
        error: `Environment "${envSlug}" not found`,
      },
    };
  }

  const connectorConfig = await deps.repository.findConnectorConfig(
    environment.id,
    connectorType
  );
  if (!connectorConfig) {
    return {
      httpStatus: 404,
      body: {
        status: "not_found",
        error: `Connector "${connectorType}" is not configured for environment "${envSlug}"`,
      },
    };
  }

  if (!connectorConfig.enabled) {
    return {
      httpStatus: 403,
      body: {
        status: "forbidden",
        error: `Connector "${connectorType}" is disabled for environment "${envSlug}"`,
      },
    };
  }

  const symptomAdapter = deps.registry.getSymptomAdapter(connectorType);
  const changeAdapter = deps.registry.getChangeAdapter(connectorType);
  if (!symptomAdapter && !changeAdapter) {
    return {
      httpStatus: 404,
      body: {
        status: "not_found",
        error: `No webhook ingestion adapter registered for "${connectorType}"`,
      },
    };
  }

  const eventType: "symptom" | "change" = symptomAdapter ? "symptom" : "change";
  const adapter = symptomAdapter ?? changeAdapter!;
  const rawPayloadForLog = safeParseRawPayload(rawBody);

  let webhookSecret: string;
  try {
    webhookSecret = decryptSecret(
      connectorConfig.webhookSecretEncrypted,
      deps.encryptionKey
    );
  } catch (error) {
    await deps.repository.logWebhookDelivery({
      environmentId: environment.id,
      source: connectorType,
      eventType,
      status: "error",
      httpStatus: 500,
      summary: "Failed to decrypt connector webhook secret",
      rawPayload: rawPayloadForLog,
      normalizedEvent: null,
    });
    return {
      httpStatus: 500,
      body: {
        status: "error",
        error: `Server configuration error: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }

  // Architectural Rule 5: Verify HMAC signature on raw bytes before trusting payload
  const signatureValid = adapter.verifySignature(
    rawBody,
    headers,
    webhookSecret
  );
  if (!signatureValid) {
    await deps.repository.logWebhookDelivery({
      environmentId: environment.id,
      source: connectorType,
      eventType,
      status: "invalid_hmac",
      httpStatus: 401,
      summary: "HMAC signature verification failed",
      rawPayload: rawPayloadForLog,
      normalizedEvent: null,
    });
    return {
      httpStatus: 401,
      body: {
        status: "invalid_hmac",
        error: "Invalid webhook signature",
      },
    };
  }

  if (symptomAdapter) {
    let parsedSymptom;
    try {
      parsedSymptom = await symptomAdapter.parseWebhook(rawBody, headers);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Invalid symptom payload";
      const details =
        error instanceof WebhookPayloadError ? error.details : undefined;
      await deps.repository.logWebhookDelivery({
        environmentId: environment.id,
        source: connectorType,
        eventType: "symptom",
        status: "error",
        httpStatus: 400,
        summary: message,
        rawPayload: rawPayloadForLog,
        normalizedEvent: null,
      });
      return {
        httpStatus: 400,
        body: { status: "error", error: message, details },
      };
    }

    const resolvedService = await deps.repository.resolveServiceAlias(
      environment.id,
      connectorType,
      parsedSymptom.service
    );

    const normalizedToInsert = {
      ...parsedSymptom,
      environmentId: environment.id,
      service: resolvedService,
    };

    const { inserted, event } =
      await deps.repository.insertSymptomEvent(normalizedToInsert);

    if (!inserted || !event) {
      await deps.repository.logWebhookDelivery({
        environmentId: environment.id,
        source: connectorType,
        eventType: "symptom",
        status: "duplicate",
        httpStatus: 200,
        externalId: parsedSymptom.externalId,
        resolvedService,
        summary: `Duplicate symptom ignored: ${parsedSymptom.title}`,
        rawPayload: rawPayloadForLog,
        normalizedEvent: null,
      });
      return {
        httpStatus: 200,
        body: {
          status: "duplicate",
          idempotent: true,
          eventType: "symptom",
          externalId: parsedSymptom.externalId,
          resolvedService,
        },
      };
    }

    await deps.repository.logWebhookDelivery({
      environmentId: environment.id,
      source: connectorType,
      eventType: "symptom",
      status: "ok",
      httpStatus: 200,
      externalId: event.externalId,
      resolvedService: event.service,
      summary: event.title,
      rawPayload: rawPayloadForLog,
      normalizedEvent: event as unknown as Record<string, unknown>,
    });

    let orchestration: OrchestrationResult | null = null;
    if (event.severity === "p0" || event.severity === "p1") {
      orchestration = await handleSevereSymptom(environment, event, deps);
    }

    return {
      httpStatus: 200,
      body: {
        status: "ok",
        eventType: "symptom",
        eventId: event.id,
        externalId: event.externalId,
        resolvedService: event.service,
        incidentId: orchestration?.incident.id,
        incidentStatus: orchestration?.incident.status,
        effectivePolicyMode: orchestration?.policyDecision?.effectiveMode,
        rollbackExecuted: orchestration?.rollback?.executed ?? false,
        rollbackSuccess: orchestration?.rollback?.success,
        healthCheckJobId: orchestration?.rollback?.healthCheckJobId ?? null,
      },
    };
  }

  // ChangeEvent ingestion branch
  let parsedChange;
  try {
    parsedChange = await changeAdapter!.parseWebhook(rawBody, headers);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Invalid change payload";
    const details =
      error instanceof WebhookPayloadError ? error.details : undefined;
    await deps.repository.logWebhookDelivery({
      environmentId: environment.id,
      source: connectorType,
      eventType: "change",
      status: "error",
      httpStatus: 400,
      summary: message,
      rawPayload: rawPayloadForLog,
      normalizedEvent: null,
    });
    return {
      httpStatus: 400,
      body: { status: "error", error: message, details },
    };
  }

  const resolvedService = await deps.repository.resolveServiceAlias(
    environment.id,
    connectorType,
    parsedChange.service
  );

  const normalizedToInsert = {
    ...parsedChange,
    environmentId: environment.id,
    service: resolvedService,
  };

  const { inserted, event } =
    await deps.repository.insertChangeEvent(normalizedToInsert);

  if (!inserted || !event) {
    await deps.repository.logWebhookDelivery({
      environmentId: environment.id,
      source: connectorType,
      eventType: "change",
      status: "duplicate",
      httpStatus: 200,
      externalId: parsedChange.externalId,
      resolvedService,
      summary: `Duplicate change ignored: ${parsedChange.summary}`,
      rawPayload: rawPayloadForLog,
      normalizedEvent: null,
    });
    return {
      httpStatus: 200,
      body: {
        status: "duplicate",
        idempotent: true,
        eventType: "change",
        externalId: parsedChange.externalId,
        resolvedService,
      },
    };
  }

  await deps.repository.logWebhookDelivery({
    environmentId: environment.id,
    source: connectorType,
    eventType: "change",
    status: "ok",
    httpStatus: 200,
    externalId: event.externalId,
    resolvedService: event.service,
    summary: event.summary,
    rawPayload: rawPayloadForLog,
    normalizedEvent: event as unknown as Record<string, unknown>,
  });

  return {
    httpStatus: 200,
    body: {
      status: "ok",
      eventType: "change",
      eventId: event.id,
      externalId: event.externalId,
      resolvedService: event.service,
    },
  };
}
