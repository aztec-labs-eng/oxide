import type { ExternalCreate } from '../config.js';
import { type CodeLookup, creationCodeHash } from './code_lookup.js';
import type { L1Code, L1CollectorMeta } from './index_format.js';
import { blockNumber, rpc } from './rpc.js';
import { PC_TRACER, type TraceResult } from './tracer.js';

/** One action of a parity-style `trace_block` result. */
interface ParityTrace {
  type: string;
  action: { to?: string; input?: string };
  result?: { gasUsed: string };
  error?: string;
  transactionHash?: string;
}

/** A transaction to trace, as the meta lists the slowest ones. */
type SlowTx = Omit<L1CollectorMeta['slowestTxs'][number], 'ms'>;

/** The highest precompile address, P256VERIFY (0x100) included. */
const MAX_PRECOMPILE = 0x1ffn;

/** What a flush found: the anchors that ran, and the units whose dispatcher entry point ran. */
export interface L1Reached {
  anchors: Set<number>;
  entries: Set<number>;
}

/** Normalizes an RPC URL so that two spellings of one endpoint compare equal. */
export function endpointKey(url: string): string {
  return new URL(url).href;
}

/**
 * Records the L1 code that one anvil ran. It traces nothing while the tests run. {@link flush} traces every block
 * from `fromBlock` to the current head once, then maps the executed program counters to anchors and to dispatcher
 * entry points.
 *
 * Code that already existed at `codeBlock` is not measured: for a suite that wraps its anvil after the Aztec setup,
 * that is the whole Aztec L1 deployment. A transaction is traced unless every action is a call to such code, to a
 * precompile, or to an account with no code. Any create, selfdestruct or failed action gets a trace.
 */
export class L1Collector {
  readonly meta: L1CollectorMeta;
  private readonly existed = new Map<string, boolean>();
  private stopAnvil?: () => Promise<void>;

  constructor(
    readonly rpcUrl: string,
    fromBlock: number,
    private readonly codeBlock: number,
    id: string,
  ) {
    this.meta = {
      id,
      rpcUrl,
      complete: false,
      fromBlock,
      toBlock: fromBlock - 1,
      blocksTraced: 0,
      txsSeen: 0,
      txsTraced: 0,
      bad: 0,
      unknownCode: 0,
      droppedHits: 0,
      clones: 0,
      ms: 0,
      slowestTxs: [],
      errors: [],
    };
  }

  /** Records a problem that makes this collector's data not valid. */
  fail(reason: string): void {
    this.meta.errors.push(reason);
  }

  /** Keeps the real anvil stop, to run after the flush. */
  deferStop(stop: () => Promise<void>): void {
    this.stopAnvil = stop;
  }

  /** Runs the real anvil stop once, if there is one. */
  async stop(): Promise<void> {
    const stop = this.stopAnvil;
    this.stopAnvil = undefined;
    if (stop) {
      await stop();
    }
  }

  /** Whether `address` had code at `codeBlock`. */
  private async existedBefore(address: string, deadline: number): Promise<boolean> {
    let existed = this.existed.get(address);
    if (existed === undefined) {
      const block = `0x${Math.max(this.codeBlock, 0).toString(16)}`;
      existed = (await rpc<string>(this.rpcUrl, 'eth_getCode', [address, block], deadline)) !== '0x';
      this.existed.set(address, existed);
    }
    return existed;
  }

  private async needsTrace(actions: ParityTrace[], deadline: number): Promise<boolean> {
    for (const action of actions) {
      if (action.type !== 'call' || action.error !== undefined) {
        return true;
      }
      const to = action.action.to?.toLowerCase();
      const ranNoCode = action.result !== undefined && BigInt(action.result.gasUsed) === 0n;
      if (to === undefined || BigInt(to) <= MAX_PRECOMPILE || ranNoCode) {
        continue;
      }
      if (!(await this.existedBefore(to, deadline))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Traces the blocks and returns the anchors that ran and the units whose dispatcher entry point ran. Every failure
   * goes into the meta.
   */
  async flush(lookup: CodeLookup, externalCreates: ExternalCreate[], deadline: number): Promise<L1Reached> {
    const started = Date.now();
    const reached: L1Reached = { anchors: new Set(), entries: new Set() };
    try {
      const head = await blockNumber(this.rpcUrl, deadline);
      const txs: SlowTx[] = [];
      for (let n = this.meta.fromBlock; n <= head; n++) {
        const traces = await rpc<ParityTrace[]>(this.rpcUrl, 'trace_block', [`0x${n.toString(16)}`], deadline);
        const byTx = new Map<string, ParityTrace[]>();
        for (const trace of traces) {
          const hash = trace.transactionHash ?? '';
          byTx.set(hash, [...(byTx.get(hash) ?? []), trace]);
        }
        for (const [hash, actions] of byTx) {
          this.meta.txsSeen++;
          if (await this.needsTrace(actions, deadline)) {
            const root = actions[0];
            const call = `${root.action.to ?? 'create'}:${root.action.input?.slice(0, 10) ?? ''}`;
            txs.push({ hash, call, gasUsed: Number(root.result?.gasUsed ?? 0) });
          }
        }
        this.meta.blocksTraced++;
        this.meta.toBlock = n;
      }
      const results = await this.traceAll(txs, lookup.contributorTails(), deadline);
      this.map(results, lookup, externalCreates, reached);
      this.meta.complete = true;
    } catch (err) {
      this.fail(`flush: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.meta.ms = Date.now() - started;
    }
    return reached;
  }

  /** Keeps the five slowest traces, so a budget problem names its transactions. */
  private noteSlow(tx: SlowTx, ms: number): void {
    const slowest = [...this.meta.slowestTxs, { ...tx, ms }].sort((a, b) => b.ms - a.ms);
    this.meta.slowestTxs = slowest.slice(0, 5);
  }

  /** Traces one transaction at a time: anvil serves `debug_traceTransaction` requests one after another. */
  private async traceAll(txs: SlowTx[], known: Record<string, 1>, deadline: number): Promise<TraceResult[]> {
    const results: TraceResult[] = [];
    for (const tx of txs) {
      const started = Date.now();
      const tracer = { tracer: PC_TRACER, tracerConfig: { known } };
      results.push(await rpc<TraceResult>(this.rpcUrl, 'debug_traceTransaction', [tx.hash, tracer], deadline));
      this.meta.txsTraced++;
      this.noteSlow(tx, Date.now() - started);
    }
    return results;
  }

  private map(results: TraceResult[], lookup: CodeLookup, externalCreates: ExternalCreate[], reached: L1Reached) {
    const allowed = new Set(externalCreates.map(c => c.codeHash));
    const createdBy = new Map<string, L1Code>();
    const clones = new Set<string>();
    const seen = new Map<string, Set<string>>();
    const addHits = (pcMap: Map<number, number>, pcs: number[]) => {
      for (const pc of pcs) {
        const anchor = pcMap.get(pc);
        if (anchor === undefined) {
          continue;
        }
        if (anchor === -1) {
          this.meta.droppedHits++;
        } else if (anchor < -1) {
          reached.entries.add(-2 - anchor);
        } else {
          reached.anchors.add(anchor);
        }
      }
    };

    for (const result of results) {
      this.meta.bad += result.bad;
      for (const [address, tail] of Object.entries(result.seen)) {
        seen.set(address, (seen.get(address) ?? new Set()).add(tail));
      }
      const addressOf = new Map(result.created.map(([address, codeIndex]) => [codeIndex, address]));
      const matches = result.codes.map((traced, codeIndex) => {
        if (traced.kind === 'runtime') {
          const code = lookup.byRuntimeTail(traced.key);
          if (code?.contributor) {
            addHits(lookup.pcMap(code, 'runtime'), traced.pcs);
          }
          return undefined;
        }
        const match = lookup.matchCreation(traced.key);
        if (match?.kind === 'artifact') {
          if (match.code.contributor) {
            addHits(lookup.pcMap(match.code, 'creation'), traced.pcs);
          }
        } else if (match?.kind === 'clone') {
          this.meta.clones++;
        } else if (!lookup.isExternal(traced.key)) {
          const codeHash = creationCodeHash(traced.key);
          if (!allowed.has(codeHash)) {
            const at = addressOf.get(codeIndex) ?? 'an unknown address';
            const size = (traced.key.length - 2) / 2;
            this.fail(`unmatched create at ${at}: code hash ${codeHash} (${size} bytes of initcode)`);
          }
        }
        return match;
      });
      for (const [address, codeIndex] of result.created) {
        const match = matches[codeIndex];
        if (match?.kind === 'artifact' && match.code.runtimeTail) {
          createdBy.set(address, match.code);
        } else if (match?.kind === 'clone') {
          clones.add(address);
        }
      }
    }

    for (const [address, tails] of seen) {
      const created = createdBy.get(address);
      if (created) {
        for (const tail of tails) {
          if (tail !== created.runtimeTail) {
            this.fail(`attribution loss: ${address} was created as ${created.artifact}, but its runtime is not`);
          }
        }
      } else if (!clones.has(address) && [...tails].some(tail => !lookup.byRuntimeTail(tail))) {
        this.meta.unknownCode++;
      }
    }
  }
}
