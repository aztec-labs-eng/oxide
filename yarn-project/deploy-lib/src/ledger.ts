import { createHash, randomUUID } from 'node:crypto';

import { DynamoLedgerStore } from './dynamo_ledger_store.js';
import type { Env } from './state.js';

export type LedgerScope = 'version' | 'resolver';

export const PROTOCOL_LEDGER_TASKS = ['deploy-portal', 'deploy-withdrawal-subsidy-manager', 'deploy-l2-token'] as const;

export const RESOLVER_LEDGER_TASKS = ['deploy-sipa-broadcaster'] as const;

export type ProtocolLedgerTask = (typeof PROTOCOL_LEDGER_TASKS)[number];
export type ResolverLedgerTask = (typeof RESOLVER_LEDGER_TASKS)[number];
export type LedgerTask = ProtocolLedgerTask | ResolverLedgerTask;

export interface LedgerEntry {
  status: 'running' | 'complete';
  inputsHash: string;
  outputs?: Record<string, unknown>;
  startedAt: string;
  completedAt?: string;
  runId: string;
}

export interface LedgerStore {
  getParam(task: string): Promise<string | undefined>;
  putParam(task: string, value: string): Promise<void>;
  /** Atomic claim write: succeeds only when the record still carries the expected prior runId
   *  (undefined = must be absent). This compare-and-swap is what makes the claim a real gate. */
  putParamIf(task: string, value: string, expectedPriorRunId: string | undefined): Promise<boolean>;
  deleteParam(task: string): Promise<boolean>;
}

export interface Claim {
  readonly runId: string;
  complete(outputs?: Record<string, unknown>): Promise<void>;
}

export class Ledger<T extends LedgerTask> {
  constructor(
    private readonly store: LedgerStore,
    private readonly tasks: readonly T[],
  ) {}

  async read(task: T): Promise<LedgerEntry | undefined> {
    const raw = await this.store.getParam(task);
    return raw ? (JSON.parse(raw) as LedgerEntry) : undefined;
  }

  async outputs(task: T): Promise<Record<string, unknown> | undefined> {
    const entry = await this.read(task);
    return entry?.status === 'complete' ? entry.outputs : undefined;
  }

  async pending(task: T, inputs: Record<string, string>, opts: { force?: boolean } = {}): Promise<boolean> {
    const existing = await this.read(task);
    if (!existing || opts.force || existing.status === 'running') {
      return true;
    }
    return existing.inputsHash !== hashInputs(inputs);
  }

  async claim(task: T, inputs: Record<string, string>, opts: { force?: boolean } = {}): Promise<Claim | undefined> {
    const inputsHash = hashInputs(inputs);
    const existing = await this.read(task);

    if (existing && !opts.force) {
      if (existing.status === 'running') {
        throw new Error(
          `${task} is already claimed by run ${existing.runId}, started ${existing.startedAt}. If that run is ` +
            'dead, check the chain for what it landed, then re-run with --force to take the claim.',
        );
      }
      if (existing.inputsHash === inputsHash) {
        return undefined;
      }
    }

    const entry: LedgerEntry = {
      status: 'running',
      inputsHash,
      startedAt: new Date().toISOString(),
      runId: randomUUID(),
    };

    // The conditional put is the whole gate: a re-claim swaps against the exact entry read above, so a
    // concurrent run that claimed in between fails here instead of double-deploying.
    if (!(await this.store.putParamIf(task, JSON.stringify(entry), existing?.runId))) {
      throw new Error(`${task} was claimed by another run while this one was starting.`);
    }

    return {
      runId: entry.runId,
      complete: async (outputs?: Record<string, unknown>) => {
        const done: LedgerEntry = { ...entry, status: 'complete', completedAt: new Date().toISOString(), outputs };
        if (!(await this.store.putParamIf(task, JSON.stringify(done), entry.runId))) {
          throw new Error(
            `${task}'s claim was taken over by another run before this one completed; not recording its outputs. ` +
              'Check the chain for what both runs landed.',
          );
        }
      },
    };
  }

  async clear(tasks: readonly T[] = this.tasks): Promise<T[]> {
    const cleared: T[] = [];
    for (const task of tasks) {
      if (await this.store.deleteParam(task)) {
        cleared.push(task);
      }
    }
    return cleared;
  }
}

export function protocolLedger(state: { env: Env; version: string }): Ledger<ProtocolLedgerTask> {
  return new Ledger(DynamoLedgerStore.forScope('version', state.env, state.version), PROTOCOL_LEDGER_TASKS);
}

export function resolverLedger(state: { env: Env }): Ledger<ResolverLedgerTask> {
  return new Ledger(DynamoLedgerStore.forScope('resolver', state.env, state.env), RESOLVER_LEDGER_TASKS);
}

export function hashInputs(inputs: Record<string, string>): string {
  const canonical = JSON.stringify(
    Object.keys(inputs)
      .sort()
      .map(k => [k, inputs[k]]),
  );
  return createHash('sha256').update(canonical).digest('hex');
}
