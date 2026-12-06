# Keel

**Keel** is a unified, closed-loop self-healing and rollback control plane for SaaS applications. It ingests symptom alerts and change events, correlates and probabilistically ranks likely root causes within strict environment boundaries, evaluates safety guardrails and policy matrices, executes two-speed reversible rollbacks, and verifies recovery via delayed 5-minute post-rollback health checks.

---

## Core Architecture

```
Symptom / Change Webhooks (HMAC-verified, idempotent, ServiceAlias-resolved)
  └─▶ Correlation & Ranking Engine (60m lookback, blast-radius tie-breaker)
        └─▶ Policy & Circuit-Breaker Engine (kill switch, stateful hard-blocks, Redis rate limit & cooldown)
              └─▶ Two-Speed Rollback Execution
                    ├─ Speed 1: Instant stop-the-bleeding (auto_heal or Slack / UI 1-click approve)
                    └─ Speed 2: Async repo hygiene (GitHub Revert PR + Slack thread update)
                          └─▶ BullMQ 5-Minute Health Check
                                ├─ Pass -> Resolve incident + post-recovery action (e.g. SQS DLQ redrive)
                                └─ Fail -> Lock service automation cooldown + notify Slack thread
```

### Guardrails by Design
- **Strict In-Process Adapters (`src/lib/adapters/types.ts`):** Vendor payloads stay isolated inside `SymptomAdapter`, `ChangeAdapter`, and `RollbackExecutor` implementations; the ranking and policy engines remain 100% vendor-blind.
- **Reversible-by-Default:** No rollback executes unless `reversible === true` and a valid, non-empty `rollbackPayload` exists. Stateful changes and stateful actions (DB migrations, RDS/DynamoDB, IAM, Kafka offset resets, Redis `FLUSHDB`) are hard-blocked at the engine, API, and executor layers.
- **Graduated Autonomy:** Every `(environmentId, connectorType, actionName)` policy defaults to `notify_only` (`disabled` | `notify_only` | `one_click` | `auto_heal`) with per-environment `Pause Auto-Heal` kill switches, Slack `allowedApproverGroup` checks, and Prod promotion confirmations.
- **Hard Environment Isolation:** Every webhook secret, encrypted vendor credential, `ServiceAlias`, policy, event, delivery log, and incident is strictly scoped to an `environmentId`.
- **HMAC Verification & Idempotency:** Every incoming webhook verifies its per-environment HMAC signature over raw request bytes (`401 invalid_hmac` logged for 15-minute Auth Error alerting) and deduplicates via `(environmentId, source, externalId)`.

---

## Supported Connectors

| Category | Connector | Endpoint | Actions |
| :--- | :--- | :--- | :--- |
| **Symptoms** | Sentry | `POST /api/webhooks/[envSlug]/sentry` | — |
| **Symptoms** | Datadog | `POST /api/webhooks/[envSlug]/datadog` | — |
| **Symptoms** | AWS SNS | `POST /api/webhooks/[envSlug]/aws_sns` | — |
| **Flags & Config** | LaunchDarkly | `POST /api/webhooks/[envSlug]/launchdarkly` | `toggle_flag_off` |
| **Flags & Config** | Custom Webhooks | `POST /api/v1/[envSlug]/events` (`X-Keel-Signature: sha256=<hex>`) | `revert_tenant_setting` |
| **Code & Deploys** | GitHub | `POST /api/webhooks/[envSlug]/github` | `create_revert_pr` |
| **Kubernetes** | ArgoCD | `POST /api/webhooks/[envSlug]/argocd` | `argocd_rollback` |
| **Kubernetes** | K8s Agent | `POST /api/webhooks/[envSlug]/k8s_agent` | `rollout_undo` *(offset resets & `FLUSHDB` hard-blocked)* |
| **Cloud / Async** | AWS EventBridge | `POST /api/webhooks/[envSlug]/aws_eventbridge` | `revert_lambda_alias`, `revert_ecs_task`, `redrive_dlq` *(RDS/DynamoDB/IAM hard-blocked)* |
| **Action UI** | Slack | `POST /api/webhooks/slack` (`X-Slack-Signature: v0=<hex>`) | Notify / 1-Click Approve / Audit cards & threaded health updates |

---

## Tech Stack

- **App & API:** Next.js 15 (App Router, TypeScript strict mode)
- **UI:** Tailwind CSS v4 + Radix / shadcn-style dark-mode ops components
- **Database:** PostgreSQL 16 + Drizzle ORM
- **Queues & Rate Limiting:** Redis 7 + BullMQ (sliding-window rate limits, cooldown locks, 5-minute post-rollback health checks)
- **Testing:** Vitest + [`@tanstack/oracles`](https://github.com/TanStack/oracles) (model-based oracle verification and mutation calibrations for policy guardrails & ranking invariants)

---

## Quickstart

### Prerequisites
- Node.js `>= 22` (pinned in `.nvmrc` to `24.22.2`)
- Docker & Docker Compose (for local PostgreSQL, Redis, and optional sandbox profiles)

### 1. Install dependencies & configure environment
```bash
nvm use
npm install
cp .env.example .env
```

Generate a 32-byte hex key for `KEEL_ENCRYPTION_KEY` in `.env`:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 2. Start PostgreSQL & Redis
```bash
docker compose up -d
```

### 3. Push schema & seed default environments
Creates `qa`, `staging`, and `prod` environments with default `notify_only` policies for every registered action:
```bash
npm run db:push
npm run db:seed
```

### 4. Run the web app & BullMQ health-check worker
```bash
npm run dev
```

In a second terminal, start the 5-minute post-rollback health-check worker:
```bash
npm run worker
```

Open http://localhost:3000:
- **`/`** — Incident Timeline (correlated incidents, suspect scoring, rollback audit log, unified event feed)
- **`/integrations`** — Per-environment connectors, Slide-Over Drawer, `ServiceAlias` mapper, and Live Event Inspector
- **`/guardrails`** — Circuit-breaker limits and `Connector × Action` Policy Matrix
- **`/simulator`** — Non-production P0 Scenario Simulator (hard-locked against `Prod`, safe dry-run rollbacks)

---

## Local Testing Harness (`/examples/keel-sandbox`)

Run the modular sandbox target app via Docker Compose profiles:
```bash
cd examples/keel-sandbox
docker compose up --build                  # Core Checkout API + /checkout UI (Bombadil)
docker compose --profile queues up --build # + ElasticMQ (SQS/DLQ), Redpanda (Kafka), worker
docker compose --profile cache up --build  # + Redis with toggleable bad-TTL/hot-key bug
```
See [examples/keel-sandbox/README.md](./examples/keel-sandbox/README.md) for `k3d` + ArgoCD Helm chart deployment (`charts/checkout-api`) and scale benchmarking notes.

---

## Scripts & Verification

```bash
npm run typecheck   # TypeScript strict check (tsc --noEmit)
npm test            # Vitest unit, integration, and @tanstack/oracles suites (94 tests)
npm run build       # Next.js production build
npm run db:studio   # Open Drizzle Studio
```

---

## Specifications

- [Complete Technical Specification](./keel_complete_technical_specification.md)
- [UI Layout & Component Specification](./keel_ui_layout_component_specification.md)
- [Agent Workspace Rules](./keel_agent_workspace_rules.md)
