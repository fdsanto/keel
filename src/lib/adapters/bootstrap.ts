import {
  CustomWebhookChangeAdapter,
  CustomWebhookRollbackExecutor,
} from "./custom-webhook";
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

  registry.registerSymptomAdapter(new SentrySymptomAdapter());

  registry.registerChangeAdapter(new LaunchDarklyChangeAdapter());
  registry.registerRollbackExecutor(new LaunchDarklyRollbackExecutor());

  registry.registerChangeAdapter(new CustomWebhookChangeAdapter());
  registry.registerRollbackExecutor(new CustomWebhookRollbackExecutor());

  if (registry === adapterRegistry) {
    defaultBootstrapped = true;
  }

  return registry;
}
