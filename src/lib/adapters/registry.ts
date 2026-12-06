import type {
  ChangeAdapter,
  ConnectorType,
  RollbackExecutor,
  SymptomAdapter,
} from "./types";

/**
 * In-process registry for vendor adapters and rollback executors.
 * Keeps route handlers and the correlation/remediation engine 100% vendor-blind.
 */
export class AdapterRegistry {
  private readonly symptomAdapters = new Map<ConnectorType, SymptomAdapter>();
  private readonly changeAdapters = new Map<ConnectorType, ChangeAdapter>();
  private readonly rollbackExecutors = new Map<ConnectorType, RollbackExecutor>();

  registerSymptomAdapter(adapter: SymptomAdapter): void {
    this.symptomAdapters.set(adapter.source, adapter);
  }

  registerChangeAdapter(adapter: ChangeAdapter): void {
    this.changeAdapters.set(adapter.source, adapter);
  }

  registerRollbackExecutor(executor: RollbackExecutor): void {
    this.rollbackExecutors.set(executor.connectorType, executor);
  }

  getSymptomAdapter(source: ConnectorType): SymptomAdapter | undefined {
    return this.symptomAdapters.get(source);
  }

  getChangeAdapter(source: ConnectorType): ChangeAdapter | undefined {
    return this.changeAdapters.get(source);
  }

  getRollbackExecutor(
    connectorType: ConnectorType
  ): RollbackExecutor | undefined {
    return this.rollbackExecutors.get(connectorType);
  }

  listRegisteredSources(): {
    symptoms: ConnectorType[];
    changes: ConnectorType[];
    executors: ConnectorType[];
  } {
    return {
      symptoms: Array.from(this.symptomAdapters.keys()),
      changes: Array.from(this.changeAdapters.keys()),
      executors: Array.from(this.rollbackExecutors.keys()),
    };
  }
}

export const adapterRegistry = new AdapterRegistry();
