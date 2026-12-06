# Keel — Complete Technical Specification

## 1. End-to-End Flow
1. **Ingest & Verify:** Incoming webhooks hit environment-scoped routes (`/api/webhooks/[envSlug]/[connector]`). The adapter verifies the **HMAC signature**, drops duplicates using `externalId`, resolves mismatched service names via `ServiceAlias`, and outputs a normalized `SymptomEvent` or `ChangeEvent`.
2. **Correlate & Rank:** When a P0/P1 `SymptomEvent` arrives, Keel pulls `ChangeEvent`s from the last 60 minutes in the **same `Environment`** and scores them by service match, tenant overlap, temporal proximity, and blast-radius tie-breaking.
3. **Verify (Optional Sandbox Gate):** If configured for the service, Keel triggers a lower-environment verification hook (synthetic check, **Bombadil** UI invariants, or **TanStack Oracles** state/API checks) before touching production.
4. **Policy & Circuit Breakers:** Keel evaluates `Environment.autoHealPaused`, hard safety breakers (never auto-heal stateful changes), Redis rate-limit/cooldown breakers, and the `(environmentId, connectorType, actionName)` row in `ActionPolicy`.
5. **Remediate (Two-Speed):**
   - **Instant Stop-the-Bleeding:** Roll back the running artifact, feature flag, or tenant setting (via `auto_heal` or Slack `1-click approve`).
   - **Async Repo Hygiene:** If a code deploy was rolled back, optionally open a GitHub `Revert PR` and post it in the Slack thread.
6. **5-Minute Health Check:** A **Redis + BullMQ** delayed job runs 5 minutes post-rollback, checks if the symptom cleared, triggers any post-recovery actions (e.g., AWS SQS DLQ redrive), and posts the final status to Slack.

---

## 2. Tech Stack
- **App & API:** Next.js (App Router, TypeScript, strict mode)
- **UI:** Tailwind CSS + shadcn/ui (dark-mode first)
- **Primary DB:** PostgreSQL + Drizzle ORM
- **Async Jobs & Timers:** Redis + BullMQ (5-min health checks, webhook retries, rate-limit counters)
- **Testing:** Vitest + `@tanstack/oracles` (for stress-testing the Policy Engine & Circuit Breakers)
- **Local Dev:** Docker Compose (Postgres, Redis, plus optional sandbox profiles)

---

## 3. Core Data Models (PostgreSQL + Drizzle)

### `Environment` (Hard Isolation Boundary)
- `id`: UUID
- `name`: string (`qa`, `staging`, `prod`)
- `slug`: string (unique)
- `slackChannelId`: string (isolates `#keel-staging` from `#prod-incidents`)
- `autoHealPaused`: boolean (default `false` — global kill switch dropping env to `notify_only`)
- `createdAt`: timestamp

### `ConnectorConfig` (Per-Environment Credentials)
- `id`: UUID
- `environmentId`: UUID (FK -> `Environment.id`)
- `connectorType`: `'sentry' | 'datadog' | 'aws_sns' | 'launchdarkly' | 'custom_webhook' | 'github' | 'argocd' | 'k8s_agent' | 'aws_eventbridge' | 'slack'`
- `enabled`: boolean
- `webhookSecret`: string (per-env HMAC secret)
- `credentials`: JSONB (encrypted per-env API keys/tokens)
- `updatedAt`: timestamp

### `ServiceAlias` (Entity Resolution)
Maps mismatched tool names to one canonical service name so correlation works across vendors.
- `id`: UUID
- `environmentId`: UUID (FK -> `Environment.id`)
- `source`: string (e.g., `'sentry'`, `'launchdarkly'`)
- `externalName`: string (e.g., `'checkout-prod'`)
- `canonicalService`: string (e.g., `'checkout'`)
- *Unique constraint:* `(environmentId, source, externalName)`

### `ActionPolicy` (Environment × Connector × Action Matrix)
- `id`: UUID
- `environmentId`: UUID (FK -> `Environment.id`)
- `connectorType`: string
- `actionName`: string (e.g., `'toggle_flag_off'`, `'revert_tenant_setting'`, `'rollout_undo'`, `'create_revert_pr'`, `'redrive_dlq'`)
- `mode`: `'disabled' | 'notify_only' | 'one_click' | 'auto_heal'` (default `'notify_only'`)
- `minConfidenceScore`: integer (0–100, default `80`)
- `allowedApproverGroup`: string | null (Slack user group ID)
- `updatedAt`: timestamp
- *Unique constraint:* `(environmentId, connectorType, actionName)`

### `ChangeEvent`
- `id`: UUID
- `environmentId`: UUID (FK -> `Environment.id`)
- `externalId`: string (idempotency key from vendor webhook)
- `source`: string
- `timestamp`: ISO-8601
- `service`: string (resolved via `ServiceAlias`)
- `tenantId`: string | null (`null` = global)
- `changeType`: `'feature_flag' | 'tenant_setting' | 'deployment' | 'infra' | 'code_merge'`
- `summary`: string
- `diff`: JSONB
- `reversible`: boolean
- `stateful`: boolean (if `true`, hard-blocked from `auto_heal`)
- `rollbackAction`: string | null (maps to `ActionPolicy.actionName`)
- `rollbackPayload`: JSONB | null
- *Unique constraint:* `(environmentId, source, externalId)`

### `SymptomEvent`
- `id`: UUID
- `environmentId`: UUID (FK -> `Environment.id`)
- `externalId`: string (idempotency key)
- `source`: string
- `timestamp`: ISO-8601
- `severity`: `'p0' | 'p1' | 'p2'`
- `service`: string (resolved via `ServiceAlias`)
- `tenantId`: string | null
- `title`: string
- `errorRate`: number | null
- `rawUrl`: string | null
- `metadata`: JSONB
- *Unique constraint:* `(environmentId, source, externalId)`

### `Incident`
- `id`: UUID
- `environmentId`: UUID (FK -> `Environment.id`)
- `symptomEventId`: UUID (FK -> `SymptomEvent.id`)
- `status`: `'open' | 'verifying' | 'rolled_back' | 'dismissed' | 'resolved' | 'rollback_failed'`
- `rankedSuspects`: JSONB (`Array<{ changeEventId: string, score: number, reasons: string[] }>`)
- `verificationStatus`: `'skipped' | 'passed' | 'failed'`
- `slackThreadTs`: string | null
- `executedRollbackId`: UUID | null
- `createdAt` / `resolvedAt`: timestamps

---

## 4. Adapter Contracts (`src/lib/adapters/types.ts`)
Every integration implements these strict in-process interfaces so the core engine remains 100% vendor-blind.

```typescript
export interface ActionDefinition {
  actionName: string;          // e.g., 'toggle_flag_off'
  label: string;               // UI display name
  defaultStateful: boolean;    // true = hard-blocked from auto_heal
}

export interface SymptomAdapter {
  source: string;
  verifySignature(rawBody: string, headers: Headers, secret: string): boolean;
  parseWebhook(rawBody: string, headers: Headers): Promise<Omit<SymptomEvent, 'id' | 'environmentId'>>;
}

export interface ChangeAdapter {
  source: string;
  verifySignature(rawBody: string, headers: Headers, secret: string): boolean;
  parseWebhook(rawBody: string, headers: Headers): Promise<Omit<ChangeEvent, 'id' | 'environmentId'>>;
}

export interface RollbackExecutor {
  connectorType: string;
  supportedActions: ActionDefinition[];
  execute(
    actionName: string,
    rollbackPayload: Record<string, unknown>,
    credentials: Record<string, unknown>
  ): Promise<{ success: boolean; message: string; externalUrl?: string }>;
}
```

---

## 5. Supported Connectors & Actions

| Category | Connector | Ingests | Supported Rollback / Recovery Actions |
| :--- | :--- | :--- | :--- |
| **Symptoms** | **Sentry** | Error/issue alerts | — |
| **Symptoms** | **Datadog** | Monitor webhooks | — |
| **Symptoms** | **AWS SNS** | CloudWatch alarms (SQS DLQ, Lambda, ECS, RDS, MSK) | — |
| **Flags & Config** | **LaunchDarkly** | Flag audit webhooks | `toggle_flag_off` |
| **Flags & Config** | **Custom Webhook** | Signed `POST /api/v1/[envSlug]/events` (tenant settings, schemas) | `revert_tenant_setting` (POSTs back to `rollbackWebhookUrl`) |
| **Code & Deploys** | **GitHub** | Merged PRs, commits, deploy events | `create_revert_pr` (async repo hygiene) |
| **Kubernetes** | **ArgoCD / K8s** | Sync/deploy events, `CrashLoopBackOff` | `argocd_rollback`, `rollout_undo` |
| **Cloud / Async** | **AWS EventBridge** | CloudTrail deploys & config changes | `revert_lambda_alias`, `revert_ecs_task`, `redrive_dlq` (`StartMessageMoveTask`) |
| **State / Infra** | **Kafka & Redis** | Consumer lag, DLT growth, memory/evictions (via Datadog/SNS) | Consumer rollback only. Offset resets & `FLUSHDB` are **hard-blocked** from auto-heal. |
| **Action UI** | **Slack** | Interactive button clicks (`/api/webhooks/slack`) | Renders Notify / 1-Click Approve / Audit cards & thread updates |

### Custom Webhook Contract (`POST /api/v1/[envSlug]/events`)
- **Security:** `X-Keel-Signature: sha256=<hex>` computed over the raw request body using `ConnectorConfig.webhookSecret`.
- **Idempotency:** Requires `externalId` (UUID or event ID); duplicate requests return `200 OK` without re-triggering correlation.

---

## 6. Correlation Engine & Guardrails

### Ranking (`src/lib/engine/ranker.ts`)
Scores all `ChangeEvent`s in the same `environmentId` from the past 60 minutes (0–100):
- **Service Match:** +40 (after `ServiceAlias` resolution)
- **Tenant Overlap:** +35 if exact `tenantId` match (+15 if global change)
- **Temporal Proximity:** Exponential decay up to +25 based on minutes before the symptom
- **Blast-Radius Tie-Breaker:** When two reversible suspects score within 10 points of each other, rank narrower-scope changes first (`feature_flag` and `tenant_setting` ahead of `deployment` or `infra`) so Keel isolates a single broken feature instead of rolling back an entire release containing unrelated healthy PRs.

### Guardrails & Evaluation Order
1. **Global Pause:** If `Environment.autoHealPaused === true`, downgrade all `auto_heal` actions to `notify_only`.
2. **Hard Circuit Breakers (Never Auto-Heal):**
   - `stateful === true` or `reversible === false` (DB migrations, RDS/DynamoDB, IAM, Kafka offset resets, Redis flush).
   - **Rate Limit (Redis):** Max 2 automated rollbacks per service per environment per 60 minutes.
   - **Cooldown (Redis):** Lock automation if a rollback fails its 5-minute health check.
3. **Policy Lookup:** Enforce `ActionPolicy.mode` and `minConfidenceScore`.

---

## 7. Web UI (4 Views + Global Env Bar)
Top bar: **Environment Switcher** (`QA` / `Staging` / `Prod`) + prominent **"Pause Auto-Heal"** kill switch.

1. **Incident Timeline (`/`):** Unified chronological feed of Symptoms (red) and Changes (blue), active incidents, and rollback audit log.
2. **Integrations (`/integrations`):** Per-environment setup cards (credentials, webhook URLs, HMAC secrets, Slack channel), `ServiceAlias` mapper, and live "Recent Incoming Events" inspector.
3. **Policies & Guardrails (`/guardrails`):** The `Connector × Action` Policy Matrix table (`Disabled` | `Notify Only` | `1-Click Approve` | `Auto-Heal`), confidence sliders, approver groups, and circuit-breaker limits.
4. **Simulator (`/simulator`):** Fire mock P0 scenarios (noisy background changes + 1 culprit) against any non-prod environment.

---

## 8. Local Testing Harness (`/examples/keel-sandbox`)
One modular target app controlled via Docker Compose profiles:
- **Core:** Checkout API + LaunchDarkly flag + tenant-settings endpoint + Sentry.
- **`--profile queues`:** ElasticMQ (SQS) / Redpanda (Kafka) + consumer worker for DLQ & lag testing.
- **`--profile cache`:** Redis with toggleable bad-TTL/hot-key bug.
- **`--profile k8s`:** Helm chart for local `k3d` + ArgoCD revision rollbacks.
- **UI Route:** Checkout page for **Bombadil** verification; benchmark at scale against the **OpenTelemetry Astronomy Shop Demo**.