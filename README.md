# Keel

**Keel** is a unified, closed-loop self-healing and rollback control plane for SaaS applications. It ingests symptom alerts and change events, correlates and probabilistically ranks likely root causes within strict environment boundaries, evaluates safety guardrails and policy matrices, executes reversible rollbacks, and verifies recovery via delayed post-rollback health checks.

---

## Core Architecture

```
Symptom / Change Webhooks (HMAC-verified, idempotent, ServiceAlias-resolved)
  └─▶ Correlation & Ranking Engine (60m lookback, blast-radius tie-breaker)
        └─▶ Policy & Circuit-Breaker Engine (kill switch, stateful hard-blocks, Redis rate limit & cooldown)
              └─▶ In-Process Rollback Executor (reversible + valid payload only)
                    └─▶ BullMQ 5-Minute Health Check (auto-resolve or engage cooldown lock)
```

### Guardrails by Design
- **Strict In-Process Adapters (`src/lib/adapters/types.ts`):** Vendor payloads stay isolated inside `SymptomAdapter`, `ChangeAdapter`, and `RollbackExecutor` implementations; the ranking and policy engines remain vendor-blind.
- **Reversible-by-Default:** No rollback executes unless `reversible === true` and a valid, non-empty `rollbackPayload` exists. Stateful changes and stateful actions (DB migrations, RDS/DynamoDB, IAM, Kafka offset resets, Redis `FLUSHDB`) are hard-blocked from `auto_heal` at both the engine and API layers.
- **Graduated Autonomy:** Every `(environmentId, connectorType, actionName)` policy defaults to `notify_only` (`disabled` | `notify_only` | `one_click` | `auto_heal`) with per-environment `Pause Auto-Heal` kill switches and Prod promotion confirmations.
- **Hard Environment Isolation:** Every webhook secret, encrypted vendor credential, `ServiceAlias`, policy, event, delivery log, and incident is strictly scoped to an `environmentId`.
- **HMAC Verification & Idempotency:** Every incoming webhook verifies its per-environment HMAC signature over raw request bytes (`401 invalid_hmac` logged for Auth Error alerting) and deduplicates via `(environmentId, source, externalId)`.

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
- Docker & Docker Compose (for local PostgreSQL and Redis)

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

Open http://localhost:3000 (configure connectors at `/integrations` and safety policies at `/guardrails`).

---

## Webhook Ingestion Endpoints

| Endpoint | Purpose | Signature Header |
| :--- | :--- | :--- |
| `POST /api/webhooks/[envSlug]/sentry` | Sentry error/issue/metric alerts | `sentry-hook-signature: <hex>` |
| `POST /api/webhooks/[envSlug]/launchdarkly` | LaunchDarkly feature flag audit events | `x-ld-signature: <hex>` |
| `POST /api/v1/[envSlug]/events` | Signed custom app/tenant change events (requires `externalId`) | `X-Keel-Signature: sha256=<hex>` |

---

## Scripts & Verification

```bash
npm run typecheck   # TypeScript strict check (tsc --noEmit)
npm test            # Vitest unit, integration, and @tanstack/oracles suites
npm run build       # Next.js production build
npm run db:studio   # Open Drizzle Studio
```

---

## Project Layout

```text
src/
├── app/
│   ├── api/
│   │   ├── environments/          # Environment-scoped control-plane REST APIs
│   │   ├── v1/[envSlug]/events/   # Signed custom webhook endpoint
│   │   └── webhooks/[envSlug]/[connector]/
│   ├── integrations/              # Connectors + Drawer, Service Aliases, Live Event Inspector
│   ├── guardrails/                # Circuit Breakers & Connector x Action Policy Matrix
│   ├── simulator/                 # Non-prod Scenario Simulator (Slice 4)
│   └── page.tsx                   # Incident Timeline (Slice 4)
├── components/
│   ├── ui/                        # Dark-mode Radix/shadcn primitives
│   ├── shell/                     # Sidebar, Environment Switcher, Kill Switch & Paused Banner
│   ├── integrations/              # Integrations tabs & slide-over drawer
│   └── guardrails/                # Safety limits & Policy Matrix
├── db/                            # Drizzle PostgreSQL schema, client & seed script
└── lib/
    ├── adapters/                  # Adapter contracts, catalog, registry, Sentry/LD/Custom adapters
    ├── control-plane/             # Control-plane service, encryption masking & Drizzle store
    ├── engine/                    # Ranker, Policy Engine, GuardrailStore, Rollback Runner, Orchestrator
    ├── ingest/                    # Vendor-blind webhook ingestion pipeline & repositories
    └── queue/                     # Redis client, BullMQ 5-minute health check & worker
```

---

## Specifications

- [Complete Technical Specification](./keel_complete_technical_specification.md)
- [UI Layout & Component Specification](./keel_ui_layout_component_specification.md)
- [Agent Workspace Rules](./keel_agent_workspace_rules.md)
