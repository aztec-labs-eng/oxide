import { createHash, randomUUID } from 'node:crypto';

const LEDGER_PREFIX = 'ledger';

const MAX_PARAM_CHARS = 4096;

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

export interface LedgerStore<S extends LedgerScope = LedgerScope> {
  readonly ledgerScope: S;
  getParam(key: string): Promise<string | undefined>;
  putParam(key: string, value: string): Promise<void>;
  putParamIfAbsent(key: string, value: string): Promise<boolean>;
  deleteParam(key: string): Promise<boolean>;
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

  key(task: T): string {
    return `${LEDGER_PREFIX}/${task}`;
  }

  async read(task: T): Promise<LedgerEntry | undefined> {
    const raw = await this.store.getParam(this.key(task));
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

    // SSM has no compare-and-swap, so a re-claim deletes and re-creates with Overwrite=false; the
    // losing racer fails on the create. Two runs deleting in lockstep can still both create in turn —
    // that residual window is milliseconds and accepted, the broadcasts themselves serialize on the
    // per-sender L1 lock.
    if (existing) {
      await this.store.deleteParam(this.key(task));
    }
    if (!(await this.store.putParamIfAbsent(this.key(task), JSON.stringify(entry)))) {
      throw new Error(`${task} was claimed by another run while this one was starting.`);
    }

    return {
      runId: entry.runId,
      complete: async (outputs?: Record<string, unknown>) => {
        const done: LedgerEntry = { ...entry, status: 'complete', completedAt: new Date().toISOString(), outputs };
        let body = JSON.stringify(done);
        if (body.length > MAX_PARAM_CHARS) {
          process.stderr.write(
            `WARNING: ${task}'s outputs are ${body.length} chars, over SSM's ${MAX_PARAM_CHARS} limit. The gate is ` +
              `recorded and the outputs are dropped — recover addresses from the chain, not from state.\n`,
          );
          body = JSON.stringify({ ...done, outputs: { truncated: true, chars: body.length } });
        }
        await this.store.putParam(this.key(task), body);
      },
    };
  }

  async clear(tasks: readonly T[] = this.tasks): Promise<T[]> {
    const cleared: T[] = [];
    for (const task of tasks) {
      if (await this.store.deleteParam(this.key(task))) {
        cleared.push(task);
      }
    }
    return cleared;
  }
}

export function protocolLedger(store: LedgerStore<'version'>): Ledger<ProtocolLedgerTask> {
  return new Ledger(store, PROTOCOL_LEDGER_TASKS);
}

export function resolverLedger(store: LedgerStore<'resolver'>): Ledger<ResolverLedgerTask> {
  return new Ledger(store, RESOLVER_LEDGER_TASKS);
}

export function hashInputs(inputs: Record<string, string>): string {
  const canonical = JSON.stringify(
    Object.keys(inputs)
      .sort()
      .map(k => [k, inputs[k]]),
  );
  return createHash('sha256').update(canonical).digest('hex');
}
