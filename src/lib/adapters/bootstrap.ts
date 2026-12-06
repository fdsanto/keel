import { ArgoCdChangeAdapter, ArgoCdRollbackExecutor } from "./argocd";
import {
  AwsEventBridgeChangeAdapter,
  AwsEventBridgeRollbackExecutor,
} from "./aws-eventbridge";
import { AwsSnsSymptomAdapter } from "./aws-sns";
import {
  CustomWebhookChangeAdapter,
  CustomWebhookRollbackExecutor,
} from "./custom-webhook";
import { DatadogSymptomAdapter } from "./datadog";
import { GitHubChangeAdapter, GitHubRollbackExecutor } from "./github";
import { K8sAgentChangeAdapter, K8sAgentRollbackExecutor } from "./k8s-agent";
import {
  LaunchDarklyChangeAdapter,
  LaunchDarklyRollbackExecutor,
} from "./launchdarkly";
import { adapterRegistry, type AdapterRegistry } from "./registry";
import { SentrySymptomAdapter } from "./sentry";

let defaultBootstrapped = false;

/**
 * Registers all built-in in-process adapters and rollback executors on the
 * target registry. Safe to call multiple times (idempotent).
 */
export function registerBuiltInAdapters(
  registry: AdapterRegistry = adapterRegistry
): AdapterRegistry {
  if (registry === adapterRegistry && defaultBootstrapped) {
    return registry;
  }

  // Symptom Adapters
  registry.registerSymptomAdapter(new SentrySymptomAdapter());
  registry.registerSymptomAdapter(new DatadogSymptomAdapter());
  registry.registerSymptomAdapter(new AwsSnsSymptomAdapter());

  // Change Adapters + Rollback Executors
  registry.registerChangeAdapter(new LaunchDarklyChangeAdapter());
  registry.registerRollbackExecutor(new LaunchDarklyRollbackExecutor());

  registry.registerChangeAdapter(new CustomWebhookChangeAdapter());
  registry.registerRollbackExecutor(new CustomWebhookRollbackExecutor());

  registry.registerChangeAdapter(new GitHubChangeAdapter());
  registry.registerRollbackExecutor(new GitHubRollbackExecutor());

  registry.registerChangeAdapter(new ArgoCdChangeAdapter());
  registry.registerRollbackExecutor(new ArgoCdRollbackExecutor());

  registry.registerChangeAdapter(new K8sAgentChangeAdapter());
  registry.registerRollbackExecutor(new K8sAgentRollbackExecutor());

  registry.registerChangeAdapter(new AwsEventBridgeChangeAdapter());
  registry.registerRollbackExecutor(new AwsEventBridgeRollbackExecutor());

  if (registry === adapterRegistry) {
    defaultBootstrapped = true;
  }

  return registry;
}
