import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type E2ECoverageConfig, loadConfig } from './config.js';
import { type CoverageHook, RUN_FINISH_HOOK, TEARDOWN_HOOK } from './hooks.js';
import { CodeLookup } from './l1/code_lookup.js';
import { readL1Index } from './l1/index_builder.js';
import type { L1Hits, L1Meta } from './l1/index_format.js';
import { L1Collector, endpointKey } from './l1/l1_collector.js';

/** The files a shard writes to `$E2E_COVERAGE_DIR`. */
export const SHARD_FILES = { l1Hits: 'l1-hits.json', l1Meta: 'l1-meta.json' } as const;

/** The coverage state of one test file. It exists only when `E2E_COVERAGE_DIR` is set. */
export class CoverageSession {
  private readonly collectors: L1Collector[] = [];
  private finished = false;

  constructor(
    readonly config: E2ECoverageConfig,
    readonly dir: string,
  ) {
    mkdirSync(dir, { recursive: true });
    for (const file of Object.values(SHARD_FILES)) {
      rmSync(join(dir, file), { force: true });
    }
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
      const index = readL1Index(this.config.l1.index);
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
  }

  /** Stops each anvil whose stop is still deferred, without tracing. The test environment calls this on teardown. */
  async teardown(): Promise<void> {
    for (const collector of this.collectors) {
      await collector.stop().catch(err => collector.fail(`anvil stop: ${String(err)}`));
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
 * `@oxide/e2e-coverage/jest-environment`.
 */
export function configureE2ECoverage(configPath: string | URL): void {
  const dir = process.env.E2E_COVERAGE_DIR;
  if (!dir) {
    return;
  }
  const current = new CoverageSession(loadConfig(configPath), dir);
  session = current;
  const hooks = globalThis as unknown as Record<symbol, CoverageHook>;
  hooks[RUN_FINISH_HOOK] = () => current.finish();
  hooks[TEARDOWN_HOOK] = () => current.teardown();
}

/** The session of this test file, or undefined when coverage is off. */
export function coverageSession(): CoverageSession | undefined {
  return session;
}
