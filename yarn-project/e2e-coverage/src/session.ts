import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type E2ECoverageConfig, loadConfig } from './config.js';
import { type CoverageHook, RUN_FINISH_HOOK, TEARDOWN_HOOK } from './hooks.js';
import { readIndex } from './index_builder.js';
import { CodeLookup } from './l1/code_lookup.js';
import type { L1Hits, L1Meta } from './l1/index_format.js';
import { L1Collector, endpointKey } from './l1/l1_collector.js';
import { installL2Coverage } from './l2/install_l2_coverage.js';
import { L2Collector, type L2Node } from './l2/l2_collector.js';
import type { L2Hits } from './l2/l2_format.js';

/** The files a shard writes to `$E2E_COVERAGE_DIR`. */
export const SHARD_FILES = {
  l1Hits: 'l1-hits.json',
  l1Meta: 'l1-meta.json',
  l2Hits: 'l2-hits.json',
  l2Meta: 'l2-meta.json',
} as const;

/** The coverage state of one test file. It exists only when `E2E_COVERAGE_DIR` is set. */
export class CoverageSession {
  private readonly collectors: L1Collector[] = [];
  /** The Noir entrypoint collector, when the config names Noir artifacts. */
  readonly l2?: L2Collector;
  private finished = false;

  constructor(
    readonly config: E2ECoverageConfig,
    readonly dir: string,
  ) {
    mkdirSync(dir, { recursive: true });
    for (const file of Object.values(SHARD_FILES)) {
      rmSync(join(dir, file), { force: true });
    }
    if (config.l2) {
      this.l2 = new L2Collector();
      this.writeL2();
    }
  }

  /**
   * Resolves the public calls that the suite sent. Call it before the node stops. It never throws: a failure goes
   * into the L2 meta.
   */
  async flushL2(node: L2Node): Promise<void> {
    if (!this.l2) {
      return;
    }
    try {
      const l2 = readIndex(this.config.index).l2;
      if (!l2) {
        throw new Error('the index has no Noir part; rebuild it');
      }
      await this.l2.flush(node, l2);
    } catch (err) {
      this.l2.meta.errors.push(`flush: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.writeL2();
  }

  /** Registers a collector for the anvil at `rpcUrl`. See {@link L1Collector} for the two blocks. */
  addCollector(rpcUrl: string, fromBlock: number, codeBlock: number): L1Collector {
    const collector = new L1Collector(rpcUrl, fromBlock, codeBlock, `l1-${this.collectors.length}`);
    this.collectors.push(collector);
    this.writeMeta();
    return collector;
  }

  /** The collectors of the anvil that one of `rpcUrls` points at. */
  collectorsFor(rpcUrls: readonly string[]): L1Collector[] {
    const keys = new Set(rpcUrls.map(endpointKey));
    return this.collectors.filter(c => keys.has(endpointKey(c.rpcUrl)));
  }

  /**
   * Traces every collector's blocks, stops each anvil, and writes the shard files. The test environment calls this on
   * `run_finish`. It never throws: each failure goes into the meta of its collector.
   */
  async finish(): Promise<void> {
    if (this.finished) {
      return;
    }
    this.finished = true;
    const anchors = new Set<number>();
    const entries = new Set<number>();
    let indexHash = '';
    let lookup: CodeLookup | undefined;
    try {
      const index = readIndex(this.config.index);
      if (index.errors.length > 0) {
        throw new Error(index.errors.join('; '));
      }
      indexHash = index.hash;
      lookup = new CodeLookup(index);
    } catch (err) {
      for (const collector of this.collectors) {
        collector.fail(`index: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const deadline = Date.now() + this.config.l1.flushBudgetMs;
    for (const collector of this.collectors) {
      try {
        if (lookup) {
          const reached = await collector.flush(lookup, this.config.l1.externalCreates, deadline);
          reached.anchors.forEach(a => anchors.add(a));
          reached.entries.forEach(u => entries.add(u));
        }
      } finally {
        await collector.stop().catch(err => collector.fail(`anvil stop: ${String(err)}`));
      }
    }
    const sorted = (values: Set<number>) => [...values].sort((a, b) => a - b);
    const hits: L1Hits = { indexHash, anchors: sorted(anchors), entries: sorted(entries) };
    this.write(SHARD_FILES.l1Hits, hits);
    this.writeMeta();
    this.writeL2(indexHash);
  }

  /** Stops each anvil whose stop is still deferred, without tracing. The test environment calls this on teardown. */
  async teardown(): Promise<void> {
    for (const collector of this.collectors) {
      await collector.stop().catch(err => collector.fail(`anvil stop: ${String(err)}`));
    }
  }

  private writeL2(indexHash = ''): void {
    if (this.l2) {
      const hits: L2Hits = { indexHash, units: this.l2.units() };
      this.write(SHARD_FILES.l2Hits, hits);
      this.write(SHARD_FILES.l2Meta, this.l2.meta);
    }
  }

  private writeMeta(): void {
    const meta: L1Meta = { collectors: this.collectors.map(c => c.meta) };
    this.write(SHARD_FILES.l1Meta, meta);
  }

  private write(file: string, data: unknown): void {
    try {
      writeFileSync(join(this.dir, file), JSON.stringify(data));
    } catch (err) {
      console.error(`e2e-coverage: cannot write ${file}:`, err);
    }
  }
}

let session: CoverageSession | undefined;

/**
 * Starts coverage for this test file when `E2E_COVERAGE_DIR` is set, and does nothing otherwise. Call it from a jest
 * setup file. It puts the `run_finish` and teardown hooks on the test global for the test environment from
 * `@oxide/e2e-coverage/jest-environment`, and installs the Noir hooks when the config names Noir artifacts.
 */
export async function configureE2ECoverage(configPath: string | URL): Promise<void> {
  const dir = process.env.E2E_COVERAGE_DIR;
  if (!dir) {
    return;
  }
  const current = new CoverageSession(loadConfig(configPath), dir);
  session = current;
  if (current.l2) {
    await installL2Coverage(() => session?.l2);
  }
  const hooks = globalThis as unknown as Record<symbol, CoverageHook>;
  hooks[RUN_FINISH_HOOK] = () => current.finish();
  hooks[TEARDOWN_HOOK] = () => current.teardown();
}

/** The session of this test file, or undefined when coverage is off. */
export function coverageSession(): CoverageSession | undefined {
  return session;
}

/** Resolves the Noir public calls of this test file while `node` still runs. It does nothing when coverage is off. */
export async function flushL2(node: L2Node): Promise<void> {
  await session?.flushL2(node);
}
