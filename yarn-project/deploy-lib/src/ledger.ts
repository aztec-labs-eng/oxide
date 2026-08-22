import { createHash, randomUUID } from 'node:crypto';

/**
 * The deploy's task ledger: one SSM record per irreversible task, holding whether it finished, what inputs it
 * ran against, and what it produced. The gate is written last, so a task that dies part-way re-runs instead of
 * reading as done.
 */

/** Key prefix under the store's own scope — `…/versions/<v>/ledger/<task>` or `…/resolver/ledger/<task>`. */
const LEDGER_PREFIX = 'ledger';

/** SSM's standard-tier value limit. A record over this keeps its gate and drops its outputs. */
const MAX_PARAM_CHARS = 4096;

/**
 * Every ledgered task, in the order the protocol runs them. Teardown clears these, so a task that is not named
 * here survives a teardown and blocks the next deploy.
 */
export const LEDGER_TASKS = [
  'deploy-portal',
  'deploy-withdrawal-subsidy-manager',
  'deploy-l2-token',
  'deploy-sipa-broadcaster',
] as const;

export type LedgerTask = (typeof LEDGER_TASKS)[number];

export interface LedgerEntry {
  status: 'running' | 'complete';
  /** Hash of the task's declared inputs. A change here re-runs the task; nothing else does. */
  inputsHash: string;
  /** What the task produced. Present once complete. */
  outputs?: Record<string, unknown>;
  startedAt: string;
  completedAt?: string;
  runId: string;
}

/** The parameter operations the ledger needs, in whatever scope the store owns. `VersionState` and
 *  `ResolverState` both satisfy this structurally, so a task can be version- or env-scoped. */
export interface LedgerStore {
  getParam(key: string): Promise<string | undefined>;
  putParam(key: string, value: string): Promise<void>;
  putParamIfAbsent(key: string, value: string): Promise<boolean>;
  deleteParam(key: string): Promise<boolean>;
}

/** A held task. Call `complete` after the irreversible work succeeds, and never before. */
export interface Claim {
  readonly runId: string;
  complete(outputs?: Record<string, unknown>): Promise<void>;
}

export class Ledger {
  constructor(private readonly store: LedgerStore) {}

  key(task: LedgerTask): string {
    return `${LEDGER_PREFIX}/${task}`;
  }

  async read(task: LedgerTask): Promise<LedgerEntry | undefined> {
    const raw = await this.store.getParam(this.key(task));
    return raw ? (JSON.parse(raw) as LedgerEntry) : undefined;
  }

  /** A task's recorded outputs, or undefined while it has not completed. This is how a task reads its predecessor. */
  async outputs(task: LedgerTask): Promise<Record<string, unknown> | undefined> {
    const entry = await this.read(task);
    return entry?.status === 'complete' ? entry.outputs : undefined;
  }

  /** Whether `claim` would take the task. Reads only, so a caller can prompt an operator before anything is written. */
  async pending(task: LedgerTask, inputs: Record<string, string>, opts: { force?: boolean } = {}): Promise<boolean> {
    const existing = await this.read(task);
    if (!existing || opts.force || existing.status === 'running') {
      return true;
    }
    return existing.inputsHash !== hashInputs(inputs);
  }

  /**
   * Take the task, or return undefined when it is already complete for these exact inputs and the caller should
   * skip it. Throws while another run holds it: a broadcast that died mid-flight needs a human to look at the
   * chain before anything re-broadcasts, so the claim never expires on its own.
   */
  async claim(
    task: LedgerTask,
    inputs: Record<string, string>,
    opts: { force?: boolean } = {},
  ): Promise<Claim | undefined> {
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

    // Only the first claim is compare-and-set; retaking a finished task races if two runs force at once.
    if (existing) {
      await this.store.putParam(this.key(task), JSON.stringify(entry));
    } else if (!(await this.store.putParamIfAbsent(this.key(task), JSON.stringify(entry)))) {
      throw new Error(`${task} was claimed by another run while this one was starting.`);
    }

    return {
      runId: entry.runId,
      complete: async (outputs?: Record<string, unknown>) => {
        const done: LedgerEntry = { ...entry, status: 'complete', completedAt: new Date().toISOString(), outputs };
        let body = JSON.stringify(done);
        if (body.length > MAX_PARAM_CHARS) {
          // Never fail a task after its irreversible work. Losing the record costs a forensic trail; losing the
          // gate costs a re-broadcast. Said out loud, because a dropped record reads as one that was never kept.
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

  /** Drop every task record, for teardown. Returns the tasks that had one. */
  async clear(tasks: readonly LedgerTask[] = LEDGER_TASKS): Promise<LedgerTask[]> {
    const cleared: LedgerTask[] = [];
    for (const task of tasks) {
      if (await this.store.deleteParam(this.key(task))) {
        cleared.push(task);
      }
    }
    return cleared;
  }
}

/** Order-independent hash of a task's declared inputs. Pass resolved values only — a live-discovered input here
 * makes the task re-run whenever it drifts. */
export function hashInputs(inputs: Record<string, string>): string {
  const canonical = JSON.stringify(
    Object.keys(inputs)
      .sort()
      .map(k => [k, inputs[k]]),
  );
  return createHash('sha256').update(canonical).digest('hex');
}
