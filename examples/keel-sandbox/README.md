# Keel Local Sandbox (`/examples/keel-sandbox`)

Modular target application controlled via Docker Compose profiles for end-to-end Keel rollback testing.

## Profiles

### 1. Core (Checkout API + Flags + Tenant Settings + Bombadil UI Route)
```bash
cd examples/keel-sandbox
docker compose up --build
```
- Checkout UI (for Bombadil UI invariant verification): `http://localhost:4000/checkout`
- Trigger a broken tenant setting (emits signed `ChangeEvent` to Keel):
  ```bash
  curl -X POST http://localhost:4000/api/admin/tenant-setting \
    -H 'Content-Type: application/json' \
    -d '{"tenantId":"tenant-acme","taxEngine":"broken-v2"}'
  ```
- Hit Checkout to trigger a 500 & emit a Sentry P0 symptom to Keel:
  ```bash
  curl -X POST http://localhost:4000/api/checkout \
    -H 'Content-Type: application/json' \
    -d '{"tenantId":"tenant-acme"}'
  ```

### 2. `--profile queues` (ElasticMQ SQS + DLQ, Redpanda Kafka, Consumer Worker)
```bash
docker compose --profile queues up --build
```
- ElasticMQ SQS endpoint: `http://localhost:9324` (`checkout-orders` + `checkout-orders-dlq`)
- Redpanda Kafka broker: `localhost:19092`

### 3. `--profile cache` (Redis Bad-TTL / Hot-Key Fault Injection)
```bash
docker compose --profile cache up --build
curl -X POST http://localhost:4000/api/admin/cache-bug \
  -H 'Content-Type: application/json' \
  -d '{"badTtlEnabled":true,"hotKeyAmplification":true}'
```

### 4. `--profile k8s` (`k3d` + ArgoCD Revision Rollbacks)
```bash
k3d cluster create keel-sandbox
docker build -t keel-sandbox/checkout-api:v1.0.0 .
k3d image import keel-sandbox/checkout-api:v1.0.0 -c keel-sandbox
helm upgrade --install checkout-api ./charts/checkout-api -n keel-sandbox --create-namespace
```

## Scale Benchmarking
To benchmark Keel correlation and policy guardrails across a multi-service microservice topology, point telemetry and deploy webhooks from the **OpenTelemetry Astronomy Shop Demo** at a Staging environment in Keel.
