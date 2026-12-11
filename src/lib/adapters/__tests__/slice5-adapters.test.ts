import { describe, expect, it, vi } from "vitest";
import {
  ArgoCdChangeAdapter,
  ArgoCdRollbackExecutor,
} from "@/lib/adapters/argocd";
import {
  AwsEventBridgeChangeAdapter,
  AwsEventBridgeRollbackExecutor,
} from "@/lib/adapters/aws-eventbridge";
import { AwsSnsSymptomAdapter } from "@/lib/adapters/aws-sns";
import { registerBuiltInAdapters } from "@/lib/adapters/bootstrap";
import { DatadogSymptomAdapter } from "@/lib/adapters/datadog";
import {
  GitHubChangeAdapter,
  GitHubRollbackExecutor,
} from "@/lib/adapters/github";
import {
  K8sAgentChangeAdapter,
  K8sAgentRollbackExecutor,
} from "@/lib/adapters/k8s-agent";
import { LaunchDarklyRollbackExecutor } from "@/lib/adapters/launchdarkly";
import { AdapterRegistry } from "@/lib/adapters/registry";
import type { Environment } from "@/lib/adapters/types";
import {
  computeHmacSha256Hex,
  encryptJson,
  encryptSecret,
} from "@/lib/crypto";
import { InMemoryGuardrailStore } from "@/lib/engine/guardrail-store";
import { executeRollback } from "@/lib/engine/rollback-runner";
import { InMemoryKeelRepository } from "@/lib/ingest/in-memory-repository";
import {
  InMemoryHealthCheckScheduler,
  runPostRollbackHealthCheck,
} from "@/lib/queue/health-check";

const TEST_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("Slice 5 Adapters (Datadog, AWS SNS, GitHub, ArgoCD, K8s Agent, AWS EventBridge)", () => {
  it("registers all built-in symptom, change, and rollback adapters", () => {
    const registry = registerBuiltInAdapters(new AdapterRegistry());
    const listed = registry.listRegisteredSources();

    expect(listed.symptoms.sort()).toEqual(["aws_sns", "datadog", "sentry"]);
    expect(listed.changes.sort()).toEqual([
      "argocd",
      "aws_eventbridge",
      "custom_webhook",
      "github",
      "k8s_agent",
      "launchdarkly",
    ]);
    expect(listed.executors.sort()).toEqual([
      "argocd",
      "aws_eventbridge",
      "custom_webhook",
      "github",
      "k8s_agent",
      "launchdarkly",
    ]);
  });

  it("DatadogSymptomAdapter verifies signature and parses Kafka consumer-lag monitor alert", async () => {
    const adapter = new DatadogSymptomAdapter();
    const rawBody = JSON.stringify({
      id: "dd-evt-101",
      alert_id: 9001,
      title: "[P1] Kafka consumer lag spike on checkout-orders",
      priority: "p1",
      alert_transition: "Triggered",
      date: Date.parse("2026-12-06T12:00:00.000Z"),
      tags: ["service:checkout", "tenant_id:tenant-acme", "env:prod"],
      link: "https://app.datadoghq.com/monitors/9001",
    });
    const secret = "dd_secret_prod";
    const headers = new Headers({
      "x-datadog-signature": computeHmacSha256Hex(rawBody, secret),
    });

    expect(adapter.verifySignature(rawBody, headers, secret)).toBe(true);
    const event = await adapter.parseWebhook(rawBody, headers);
    expect(event).toMatchObject({
      externalId: "dd-evt-101",
      source: "datadog",
      severity: "p0",
      service: "checkout",
      tenantId: "tenant-acme",
      rawUrl: "https://app.datadoghq.com/monitors/9001",
    });
  });

  it("AwsSnsSymptomAdapter verifies signature and parses CloudWatch SQS DLQ alarm inside SNS Message", async () => {
    const adapter = new AwsSnsSymptomAdapter();
    const rawBody = JSON.stringify({
      Type: "Notification",
      MessageId: "sns-msg-555",
      TopicArn: "arn:aws:sns:us-east-1:123456789012:prod-alarms",
      Timestamp: "2026-12-06T12:00:00.000Z",
      Message: JSON.stringify({
        AlarmName: "checkout-dlq-growth",
        NewStateValue: "ALARM",
        NewStateReason: "Threshold Crossed: 42 messages in DLQ",
        Trigger: {
          Namespace: "AWS/SQS",
          MetricName: "ApproximateNumberOfMessagesVisible",
          Dimensions: [{ name: "QueueName", value: "checkout" }],
        },
      }),
    });
    const secret = "sns_secret_prod";
    const headers = new Headers({
      "x-keel-signature": `sha256=${computeHmacSha256Hex(rawBody, secret)}`,
    });

    expect(adapter.verifySignature(rawBody, headers, secret)).toBe(true);
    const event = await adapter.parseWebhook(rawBody, headers);
    expect(event).toMatchObject({
      externalId: "sns-msg-555",
      source: "aws_sns",
      severity: "p0",
      service: "checkout",
    });
    expect(event.title).toContain("checkout-dlq-growth");
  });

  it("GitHubChangeAdapter & GitHubRollbackExecutor verify sha256 signature, parse merged PR, and open a Revert PR", async () => {
    const adapter = new GitHubChangeAdapter();
    const rawBody = JSON.stringify({
      action: "closed",
      pull_request: {
        number: 412,
        title: "Upgrade stripe client v17",
        merged: true,
        merged_at: "2026-12-06T11:55:00.000Z",
        merge_commit_sha: "abc1234567890def",
        base: { ref: "main" },
        labels: [{ name: "service:checkout" }],
        user: { login: "alice" },
      },
      repository: {
        name: "commerce-monorepo",
        full_name: "acme/commerce-monorepo",
        owner: { login: "acme" },
      },
    });
    const secret = "gh_webhook_secret";
    const headers = new Headers({
      "x-github-event": "pull_request",
      "x-github-delivery": "gh-deliv-1",
      "x-hub-signature-256": `sha256=${computeHmacSha256Hex(rawBody, secret)}`,
    });

    expect(adapter.verifySignature(rawBody, headers, secret)).toBe(true);
    const change = await adapter.parseWebhook(rawBody, headers);
    expect(change).toMatchObject({
      source: "github",
      service: "checkout",
      changeType: "code_merge",
      reversible: true,
      rollbackAction: "create_revert_pr",
    });

    const ghFetch = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/git/commits/abc1234567890def")) {
        return new Response(
          JSON.stringify({ parents: [{ sha: "parent999" }] }),
          { status: 200 }
        );
      }
      if (u.endsWith("/git/commits/parent999")) {
        return new Response(
          JSON.stringify({ tree: { sha: "tree_pre_merge" } }),
          { status: 200 }
        );
      }
      if (u.endsWith("/git/ref/heads/main")) {
        return new Response(
          JSON.stringify({ object: { sha: "head_main_sha" } }),
          { status: 200 }
        );
      }
      if (u.endsWith("/git/commits") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "revert_commit_sha" }), {
          status: 201,
        });
      }
      if (u.endsWith("/git/refs") && init?.method === "POST") {
        return new Response(JSON.stringify({ ref: "refs/heads/keel/revert-abc1234" }), {
          status: 201,
        });
      }
      if (u.endsWith("/pulls") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            number: 413,
            html_url: "https://github.com/acme/commerce-monorepo/pull/413",
          }),
          { status: 201 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const executor = new GitHubRollbackExecutor({ fetchImpl: ghFetch });
    const result = await executor.execute(
      "create_revert_pr",
      change.rollbackPayload!,
      { token: "ghp_secret_token" }
    );
    expect(result.success).toBe(true);
    expect(result.externalUrl).toBe(
      "https://github.com/acme/commerce-monorepo/pull/413"
    );
    expect(ghFetch).toHaveBeenCalledTimes(6);
  });

  it("ArgoCdChangeAdapter & ArgoCdRollbackExecutor extract prior history revision and invoke rollback API", async () => {
    const adapter = new ArgoCdChangeAdapter();
    const rawBody = JSON.stringify({
      application: {
        metadata: {
          name: "checkout-prod",
          labels: { "keel.dev/service": "checkout" },
        },
        status: {
          sync: { revision: "rev-200" },
          history: [
            { id: 14, revision: "rev-199", deployedAt: "2026-12-06T10:00:00.000Z" },
            { id: 15, revision: "rev-200", deployedAt: "2026-12-06T11:58:00.000Z" },
          ],
        },
      },
    });
    const secret = "argocd_secret";
    const headers = new Headers({
      "x-argocd-signature": computeHmacSha256Hex(rawBody, secret),
    });
    expect(adapter.verifySignature(rawBody, headers, secret)).toBe(true);

    const change = await adapter.parseWebhook(rawBody, headers);
    expect(change).toMatchObject({
      service: "checkout",
      changeType: "deployment",
      reversible: true,
      rollbackAction: "argocd_rollback",
      rollbackPayload: { appName: "checkout-prod", revisionId: 14 },
    });

    const argoFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    const executor = new ArgoCdRollbackExecutor({ fetchImpl: argoFetch });
    const res = await executor.execute(
      "argocd_rollback",
      change.rollbackPayload!,
      { serverUrl: "https://argocd.internal", authToken: "jwt-token" }
    );
    expect(res.success).toBe(true);
    expect(argoFetch).toHaveBeenCalledWith(
      "https://argocd.internal/api/v1/applications/checkout-prod/rollback",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("K8sAgentRollbackExecutor executes rollout_undo and hard-blocks reset_kafka_offsets / flush_redis_db", async () => {
    const adapter = new K8sAgentChangeAdapter();
    const rawBody = JSON.stringify({
      externalId: "k8s-rollout-99",
      service: "checkout",
      namespace: "prod",
      deployment: "checkout-api",
      summary: "Updated checkout-api image to v2.5.0",
      currentImage: "ghcr.io/acme/checkout:v2.5.0",
      previousImage: "ghcr.io/acme/checkout:v2.4.9",
      previousRevision: 8,
    });
    const secret = "k8s_secret";
    const headers = new Headers({
      "x-keel-signature": `sha256=${computeHmacSha256Hex(rawBody, secret)}`,
    });
    expect(adapter.verifySignature(rawBody, headers, secret)).toBe(true);
    const change = await adapter.parseWebhook(rawBody, headers);
    expect(change.rollbackAction).toBe("rollout_undo");

    const k8sFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ kind: "Deployment" }), { status: 200 })
    );
    const executor = new K8sAgentRollbackExecutor({ fetchImpl: k8sFetch });

    const undoRes = await executor.execute(
      "rollout_undo",
      change.rollbackPayload!,
      { clusterEndpoint: "https://k8s.internal:6443", bearerToken: "sa-jwt" }
    );
    expect(undoRes.success).toBe(true);
    expect(k8sFetch).toHaveBeenCalledTimes(1);

    const blockedKafka = await executor.execute(
      "reset_kafka_offsets",
      { group: "checkout-consumers" },
      { clusterEndpoint: "https://k8s.internal:6443", bearerToken: "sa-jwt" }
    );
    const blockedRedis = await executor.execute(
      "flush_redis_db",
      { dbIndex: 0 },
      { clusterEndpoint: "https://k8s.internal:6443", bearerToken: "sa-jwt" }
    );
    expect(blockedKafka.success).toBe(false);
    expect(blockedKafka.message).toContain("Hard-blocked");
    expect(blockedRedis.success).toBe(false);
    expect(blockedRedis.message).toContain("Hard-blocked");
    expect(k8sFetch).toHaveBeenCalledTimes(1);
  });

  it("AwsEventBridge adapter & executor handle Lambda, ECS, SQS DLQ redrive with SigV4, and hard-block RDS/IAM", async () => {
    const adapter = new AwsEventBridgeChangeAdapter();
    const rdsRaw = JSON.stringify({
      id: "eb-rds-1",
      source: "aws.rds",
      region: "us-east-1",
      detail: {
        eventSource: "rds.amazonaws.com",
        eventName: "ModifyDBInstance",
        requestParameters: { dBInstanceIdentifier: "checkout-primary-db" },
      },
    });
    const rdsEvent = await adapter.parseWebhook(rdsRaw, new Headers());
    expect(rdsEvent.stateful).toBe(true);
    expect(rdsEvent.reversible).toBe(false);

    const awsFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
      return new Response(JSON.stringify({ TaskHandle: "move-task-xyz" }), {
        status: 200,
      });
    });
    const executor = new AwsEventBridgeRollbackExecutor({ fetchImpl: awsFetch });
    const creds = {
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    };

    const blockedRds = await executor.execute("modify_stateful_infra", {}, creds);
    expect(blockedRds.success).toBe(false);
    expect(blockedRds.message).toContain("Hard-blocked");

    const lambdaRes = await executor.execute(
      "revert_lambda_alias",
      { functionName: "checkout-fn", aliasName: "live", previousVersion: "12" },
      creds
    );
    const ecsRes = await executor.execute(
      "revert_ecs_task",
      {
        cluster: "prod-cluster",
        service: "checkout",
        previousTaskDefinition: "checkout:41",
      },
      creds
    );
    const dlqRes = await executor.execute(
      "redrive_dlq",
      {
        sourceArn: "arn:aws:sqs:us-east-1:123456789012:checkout-dlq",
        destinationArn: "arn:aws:sqs:us-east-1:123456789012:checkout",
      },
      creds
    );

    expect(lambdaRes.success).toBe(true);
    expect(ecsRes.success).toBe(true);
    expect(dlqRes.success).toBe(true);
    expect(awsFetch).toHaveBeenCalledTimes(3);

    // Every AWS call carries AWS4-HMAC-SHA256 Authorization header
    for (const call of awsFetch.mock.calls) {
      const headers = call[1]?.headers as Record<string, string>;
      expect(headers["Authorization"]).toMatch(/^AWS4-HMAC-SHA256 /);
    }
  });

  it("executes two-speed remediation: ArgoCD rollback -> async GitHub Revert PR -> 5m health check -> SQS DLQ redrive", async () => {
    const repository = new InMemoryKeelRepository();
    const guardrailStore = new InMemoryGuardrailStore();
    const scheduler = new InMemoryHealthCheckScheduler();
    const registry = new AdapterRegistry();

    const argoFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    const ghFetch = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/git/commits/deadbeef1234")) {
        return new Response(JSON.stringify({ parents: [{ sha: "p1" }] }), { status: 200 });
      }
      if (u.endsWith("/git/commits/p1")) {
        return new Response(JSON.stringify({ tree: { sha: "t1" } }), { status: 200 });
      }
      if (u.endsWith("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "h1" } }), { status: 200 });
      }
      if (u.endsWith("/git/commits") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "rc1" }), { status: 201 });
      }
      if (u.endsWith("/git/refs") && init?.method === "POST") {
        return new Response(JSON.stringify({ ref: "refs/heads/keel/revert-deadbee" }), { status: 201 });
      }
      return new Response(
        JSON.stringify({
          number: 99,
          html_url: "https://github.com/acme/checkout/pull/99",
        }),
        { status: 201 }
      );
    });
    const awsFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ TaskHandle: "redrive-handle-1" }), {
        status: 200,
      })
    );

    registry.registerRollbackExecutor(
      new ArgoCdRollbackExecutor({ fetchImpl: argoFetch })
    );
    registry.registerRollbackExecutor(
      new GitHubRollbackExecutor({ fetchImpl: ghFetch })
    );
    registry.registerRollbackExecutor(
      new AwsEventBridgeRollbackExecutor({ fetchImpl: awsFetch })
    );

    const prod: Environment = {
      id: "env-prod",
      name: "Prod",
      slug: "prod",
      slackChannelId: "#prod-incidents",
      autoHealPaused: false,
      rateLimitMaxRollbacks: 2,
      rateLimitWindowMinutes: 60,
      cooldownOnHealthCheckFailure: true,
      cooldownMinutes: 30,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    repository.addEnvironment(prod);

    repository.addConnectorConfig({
      id: "cfg-argo",
      environmentId: prod.id,
      connectorType: "argocd",
      enabled: true,
      webhookSecretEncrypted: encryptSecret("s1", TEST_KEY),
      credentials: {
        ciphertext: encryptJson(
          { serverUrl: "https://argocd.internal", authToken: "argo-jwt" },
          TEST_KEY
        ),
        keyVersion: 1,
      },
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    repository.addConnectorConfig({
      id: "cfg-gh",
      environmentId: prod.id,
      connectorType: "github",
      enabled: true,
      webhookSecretEncrypted: encryptSecret("s2", TEST_KEY),
      credentials: {
        ciphertext: encryptJson(
          { token: "ghp_tok", owner: "acme", repo: "checkout" },
          TEST_KEY
        ),
        keyVersion: 1,
      },
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    repository.addConnectorConfig({
      id: "cfg-aws",
      environmentId: prod.id,
      connectorType: "aws_eventbridge",
      enabled: true,
      webhookSecretEncrypted: encryptSecret("s3", TEST_KEY),
      credentials: {
        ciphertext: encryptJson(
          {
            region: "us-east-1",
            accessKeyId: "AKIA_TEST",
            secretAccessKey: "SECRET_TEST",
          },
          TEST_KEY
        ),
        keyVersion: 1,
      },
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    repository.addActionPolicy({
      id: "pol-gh",
      environmentId: prod.id,
      connectorType: "github",
      actionName: "create_revert_pr",
      mode: "auto_heal",
      minConfidenceScore: 80,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    repository.addActionPolicy({
      id: "pol-dlq",
      environmentId: prod.id,
      connectorType: "aws_eventbridge",
      actionName: "redrive_dlq",
      mode: "auto_heal",
      minConfidenceScore: 80,
      allowedApproverGroup: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const { event: change } = await repository.insertChangeEvent({
      environmentId: prod.id,
      externalId: "argo-sync-22",
      source: "argocd",
      timestamp: new Date(nowMs - 120_000).toISOString(),
      service: "checkout",
      tenantId: null,
      changeType: "deployment",
      summary: "ArgoCD synced checkout v2.10.0",
      diff: {},
      reversible: true,
      stateful: false,
      rollbackAction: "argocd_rollback",
      rollbackPayload: {
        appName: "checkout-prod",
        revisionId: 21,
        githubRevert: {
          owner: "acme",
          repo: "checkout",
          mergeCommitSha: "deadbeef1234",
          baseBranch: "main",
          prNumber: 98,
          title: "Refactor checkout worker",
        },
        postRecoveryAction: {
          connectorType: "aws_eventbridge",
          actionName: "redrive_dlq",
          payload: {
            sourceArn: "arn:aws:sqs:us-east-1:123456789012:checkout-dlq",
          },
        },
      },
    });
    const { event: symptom } = await repository.insertSymptomEvent({
      environmentId: prod.id,
      externalId: "sns-dlq-1",
      source: "aws_sns",
      timestamp: new Date(nowMs).toISOString(),
      severity: "p0",
      service: "checkout",
      tenantId: null,
      title: "checkout-dlq-growth",
      errorRate: null,
      rawUrl: null,
      metadata: {},
    });
    const incident = await repository.createIncident({
      environmentId: prod.id,
      symptomEventId: symptom!.id,
      rankedSuspects: [{ changeEventId: change!.id, score: 85, reasons: [] }],
    });

    // Speed 1 + Speed 2: instant ArgoCD rollback + async GitHub Revert PR
    const rollbackRes = await executeRollback(
      {
        environment: prod,
        incidentId: incident.id,
        change: change!,
        modeUsed: "auto_heal",
        triggeredBy: "auto_heal",
        nowMs,
      },
      {
        repository,
        registry,
        guardrailStore,
        healthCheckScheduler: scheduler,
        encryptionKey: TEST_KEY,
      }
    );

    expect(rollbackRes.success).toBe(true);
    expect(rollbackRes.revertPr?.attempted).toBe(true);
    expect(rollbackRes.revertPr?.success).toBe(true);
    expect(rollbackRes.revertPr?.externalUrl).toBe(
      "https://github.com/acme/checkout/pull/99"
    );
    expect(repository.rollbackExecutions).toHaveLength(2); // ArgoCD + GitHub Revert PR

    // 5-Minute Health Check passes -> triggers post-recovery SQS DLQ redrive
    const hcOutcome = await runPostRollbackHealthCheck(
      scheduler.scheduled[0]!.job,
      {
        repository,
        guardrailStore,
        registry,
        encryptionKey: TEST_KEY,
        nowMs: nowMs + 5 * 60_000,
      }
    );

    expect(hcOutcome.healthy).toBe(true);
    expect(hcOutcome.postRecoveryResult?.attempted).toBe(true);
    expect(hcOutcome.postRecoveryResult?.success).toBe(true);
    expect(awsFetch).toHaveBeenCalledTimes(1);
    expect(hcOutcome.reason).toContain("StartMessageMoveTask");
  });

  it("supports custom local endpointUrl on aws_eventbridge + postRecoveryAction passthrough + SSRF protection", async () => {
    const adapter = new AwsEventBridgeChangeAdapter();
    const ecsRaw = JSON.stringify({
      id: "eb-ecs-local-1",
      source: "aws.ecs",
      region: "us-east-1",
      detail: {
        eventSource: "ecs.amazonaws.com",
        eventName: "UpdateService",
        service: "invoice-worker",
        requestParameters: {
          cluster: "staging-cluster",
          service: "invoice-worker",
          taskDefinition: "invoice-worker:2-broken",
        },
        previousState: {
          taskDefinition: "invoice-worker:1",
        },
        postRecoveryAction: {
          connectorType: "aws_eventbridge",
          actionName: "redrive_dlq",
          payload: {
            sourceArn: "arn:aws:sqs:us-east-1:000000000000:invoice-jobs-dlq",
            destinationArn: "arn:aws:sqs:us-east-1:000000000000:invoice-jobs",
          },
        },
      },
    });
    const parsed = await adapter.parseWebhook(ecsRaw, new Headers());
    expect(parsed.rollbackAction).toBe("revert_ecs_task");
    expect(parsed.rollbackPayload?.postRecoveryAction).toMatchObject({
      connectorType: "aws_eventbridge",
      actionName: "redrive_dlq",
    });

    const localFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
      return new Response(JSON.stringify({ TaskHandle: "local-move-1" }), {
        status: 200,
      });
    });
    const executor = new AwsEventBridgeRollbackExecutor({
      fetchImpl: localFetch,
    });

    // Local endpoint works for ECS, Lambda, and SQS
    const localCreds = {
      region: "us-east-1",
      accessKeyId: "test",
      secretAccessKey: "test",
      endpointUrl: "http://localhost:4566",
    };
    const ecsRes = await executor.execute(
      "revert_ecs_task",
      parsed.rollbackPayload!,
      localCreds
    );
    expect(ecsRes.success).toBe(true);
    expect(String(localFetch.mock.calls[0]?.[0])).toBe("http://localhost:4566/");

    const lambdaRes = await executor.execute(
      "revert_lambda_alias",
      { functionName: "pdf-gen", aliasName: "live", previousVersion: "1" },
      localCreds
    );
    expect(lambdaRes.success).toBe(true);
    expect(String(localFetch.mock.calls[1]?.[0])).toBe(
      "http://localhost:4566/2015-03-31/functions/pdf-gen/aliases/live"
    );

    const sqsRes = await executor.execute(
      "redrive_dlq",
      { sourceArn: "arn:aws:sqs:us-east-1:000000000000:invoice-jobs-dlq" },
      localCreds
    );
    expect(sqsRes.success).toBe(true);
    expect(String(localFetch.mock.calls[2]?.[0])).toBe("http://localhost:4566/");

    // Cloud metadata endpoint is hard-blocked
    const blocked = await executor.execute("revert_ecs_task", parsed.rollbackPayload!, {
      ...localCreds,
      endpointUrl: "http://169.254.169.254",
    });
    expect(blocked.success).toBe(false);
    expect(blocked.message).toContain("metadata");
  });

  it("supports custom local apiBaseUrl on LaunchDarklyRollbackExecutor and blocks unsafe URLs", async () => {
    const ldFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ key: "checkout-express-v2", on: false }), {
        status: 200,
      })
    );
    const executor = new LaunchDarklyRollbackExecutor({ fetchImpl: ldFetch });

    const res = await executor.execute(
      "toggle_flag_off",
      {
        projectKey: "default",
        environmentKey: "staging",
        flagKey: "checkout-express-v2",
      },
      {
        apiKey: "api-local-demo",
        apiBaseUrl: "http://localhost:4101",
      }
    );
    expect(res.success).toBe(true);
    expect(String(ldFetch.mock.calls[0]?.[0])).toBe(
      "http://localhost:4101/api/v2/flags/default/checkout-express-v2"
    );

    const blocked = await executor.execute(
      "toggle_flag_off",
      {
        projectKey: "default",
        environmentKey: "staging",
        flagKey: "checkout-express-v2",
      },
      {
        apiKey: "api-local-demo",
        apiBaseUrl: "http://169.254.169.254",
      }
    );
    expect(blocked.success).toBe(false);
    expect(blocked.message).toContain("metadata");
  });
});
