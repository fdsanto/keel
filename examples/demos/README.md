# Keel 5-App Local Demo Suite (`/examples/demos`)

Five dedicated, isolated demo apps — one per failure mode and rollback mechanism — plus a unified **Demo Hub** at `http://localhost:4100`.

## Apps & Ports

| Port | App | Real Infrastructure | What It Tests |
|---|---|---|---|
| `4100` | **Demo Hub** | Proxies all 5 apps | Live health overview + quick links + Reset All |
| `4101` | **Demo 1 · `checkout-app`** | Local LaunchDarkly semantic-patch API + custom webhook | `launchdarkly:toggle_flag_off` vs competing ECS deploy (blast-radius tie-breaker) & tenant-scoped `custom_webhook:revert_tenant_setting` |
| `4102` | **Demo 2 · `invoice-worker`** | **Redpanda** (real Kafka `:19092`) + **ElasticMQ** (real SQS/DLQ `:9324`) + `aws-sim` | Broken ECS worker fills real SQS DLQ → `aws_sns` alarm → `revert_ecs_task` → BullMQ health check → real `redrive_dlq` (`StartMessageMoveTask`) drains DLQ + Kafka offset hard-block |
| `4103` | **Demo 3 · `catalog-cache-api`** | **Redis 7** (`demo-redis:6380`, separate from Keel's Redis) | Real Redis storing live user sessions + catalog cache; reverts bad TTL config while hard-blocking `flush_redis_db` |
| `4104` | **Demo 4 · `payments-k8s`** | **`k3d` Kubernetes** (`keel-sandbox` namespace) | Real K8s Deployment `v2.0.0-broken` → Keel executes real `k8s_agent:rollout_undo` back to `v1.0.0` |
| `4105` | **Demo 5 · `orders-aws-sim`** | **`aws-sim` (`:4566`)** | Real SigV4 `revert_ecs_task`, `revert_lambda_alias`, and hard-blocked stateful RDS `modify_stateful_infra` |

## Quick Start

1. Start Keel (`npm run dev` + `npm run worker`, optionally with `KEEL_HEALTH_CHECK_DELAY_MS=15000` for fast local health checks).
2. Configure Keel Staging connectors & secrets (never touches `prod`):
   ```bash
   node examples/demos/scripts/bootstrap-keel-staging.mjs          # auto_heal mode
   # or: node examples/demos/scripts/bootstrap-keel-staging.mjs --mode=one_click
   ```
3. Boot the Docker demo stack (Redpanda + ElasticMQ + Redis + `aws-sim` + 4 apps + Demo Hub):
   ```bash
   cd examples/demos
   docker compose --env-file .env.demo up -d --build
   ```
4. For Demo 4 (`payments-k8s` in `k3d`), keep `kubectl proxy --port=8001` and `kubectl port-forward svc/payments-k8s -n keel-sandbox 4104:4104` running.
5. Open **`http://localhost:4100`** (Demo Hub) and **`http://localhost:3000`** (Keel Staging Timeline).
