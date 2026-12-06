# Keel — Workspace Rules for AI Agents

## Project Overview
Keel is a unified, closed-loop self-healing and rollback control plane for SaaS applications. It ingests symptom events (errors/alerts) and change events (feature flags, tenant settings, code merges, deploys), probabilistically ranks likely root causes, optionally verifies fixes, and executes safe two-speed rollbacks with strict guardrails.

## Tech Stack
- **Framework:** Next.js (App Router, TypeScript, strict mode)
- **UI:** Tailwind CSS + shadcn/ui (dark-mode first, high-density ops aesthetic)
- **Primary Database:** PostgreSQL with Drizzle ORM
- **Async Jobs & Rate Limiting:** Redis + BullMQ (5-minute post-rollback health checks, webhook burst buffering, circuit-breaker counters)
- **Testing:** Vitest (unit/integration tests for ranking & adapters) + `@tanstack/oracles` (stress-testing the Policy Engine & Circuit Breakers)
- **Local Infra:** Docker Compose (Postgres, Redis, plus modular sandbox profiles)

## Architectural Rules
1. **Strict In-Process Adapter Pattern:** All external integrations MUST implement the core interfaces in `src/lib/adapters/types.ts` (`SymptomAdapter`, `ChangeAdapter`, `RollbackExecutor`). Never leak vendor-specific JSON payloads into the correlation engine or database core.
2. **Reversible-by-Default Guardrails:** Never execute a rollback unless `reversible === true` and a valid `rollbackPayload` exists. Stateful changes (e.g., DB migrations, IAM, RDS, Kafka offset resets, Redis flush) are observe-only and must be hard-blocked by circuit breakers.
3. **Graduated Autonomy & Policy Matrix:** Never execute a remediation without evaluating `Environment.autoHealPaused`, hard circuit breakers, and the `(environmentId, connectorType, actionName)` row in `ActionPolicy`. Default all new policies to `notify_only`.
4. **Hard Environment Isolation:** Every webhook, credential, `ServiceAlias`, event, and incident MUST be scoped to an `environmentId`. Never share credentials or correlate events across different environments.
5. **Security & Idempotency:** Every incoming webhook MUST verify its HMAC signature against the environment's `ConnectorConfig.webhookSecret` and deduplicate via `(environmentId, source, externalId)`.

## Agent Workflow Rules
- **Plan First:** Before writing code for a new feature or schema change, present a concise implementation plan and wait for approval.
- **Keep Diffs Focused:** Build one vertical slice at a time while keeping the unified architecture intact.
- **Test the Math:** Any change to the correlation/ranking engine (`src/lib/engine/ranker.ts`) or policy guardrails MUST include Vitest tests using mock noisy event streams (and blast-radius tie-breaker cases).
- **Safety:** Never run destructive database resets or external live-API rollback calls without explicit confirmation.