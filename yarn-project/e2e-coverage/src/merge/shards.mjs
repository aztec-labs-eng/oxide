import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { mergeLineHits, parseLcov } from './lcov.mjs';

/**
 * @typedef {import('../l1/index_format.js').L1Hits} L1Hits
 * @typedef {import('../l1/index_format.js').L1Meta} L1Meta
 * @typedef {import('../l1/index_format.js').L1CollectorMeta} L1CollectorMeta
 * @typedef {import('./lcov.mjs').LineHits} LineHits
 * @typedef {object} ShardRecord
 * @property {string} suite
 * @property {'passed' | 'failed'} testOutcome
 * @typedef {object} ShardResult
 * @property {string} suite
 * @property {'passed' | 'failed' | 'missing'} testOutcome
 * @property {string} [dir]
 * @property {boolean} valid
 * @property {string[]} problems
 * @property {L1CollectorMeta[]} collectors
 * @typedef {object} ShardSet
 * @property {ShardResult[]} shards One per expected suite.
 * @property {string[]} problems Problems that no suite owns, for example a shard of an unexpected suite.
 * @property {Set<number>} anchors The anchors that ran, from the valid shards.
 * @property {Set<number>} entries The units whose dispatcher entry point ran, from the valid shards.
 * @property {LineHits} tsLines The TS line hits, from the valid shards.
 */

/**
 * @param {string} path
 * @returns {any}
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Checks one shard directory and returns its problems. A shard is valid when every L1 collector finished with no
 * error, no bad frame, and a trace of every block in its interval, when its hits come from `indexHash`, and when jest
 * wrote its TS coverage.
 * @param {string} dir
 * @param {string} indexHash
 * @returns {{ problems: string[], collectors: L1CollectorMeta[], anchors: number[], entries: number[],
 *   tsLines: LineHits }}
 */
function checkShard(dir, indexHash) {
  /** @type {string[]} */
  const problems = [];
  const metaPath = join(dir, 'l1-meta.json');
  const hitsPath = join(dir, 'l1-hits.json');
  /** @type {L1CollectorMeta[]} */
  let collectors = [];
  /** @type {number[]} */
  let anchors = [];
  /** @type {number[]} */
  let entries = [];
  if (!existsSync(metaPath)) {
    problems.push('no l1-meta.json');
  } else {
    collectors = /** @type {L1Meta} */ (readJson(metaPath)).collectors ?? [];
    if (collectors.length === 0) {
      problems.push('no L1 collector: the suite never wrapped its anvil');
    }
    for (const c of collectors) {
      const blocks = c.toBlock - c.fromBlock + 1;
      if (!c.complete) {
        problems.push(`${c.id}: the flush did not finish`);
      }
      if (c.bad > 0) {
        problems.push(`${c.id}: ${c.bad} bad frames`);
      }
      if (c.blocksTraced !== blocks) {
        problems.push(`${c.id}: traced ${c.blocksTraced} of ${blocks} blocks`);
      }
      problems.push(...c.errors.map(e => `${c.id}: ${e}`));
    }
  }
  if (!existsSync(hitsPath)) {
    problems.push('no l1-hits.json');
  } else {
    const hits = /** @type {L1Hits} */ (readJson(hitsPath));
    if (hits.indexHash !== indexHash) {
      problems.push(`the hits come from index ${hits.indexHash || '(none)'}, not ${indexHash}`);
    }
    anchors = hits.anchors;
    entries = hits.entries ?? [];
  }
  const tsPath = join(dir, 'ts', 'lcov.info');
  /** @type {LineHits} */
  let tsLines = new Map();
  if (!existsSync(tsPath)) {
    problems.push('no ts/lcov.info');
  } else {
    try {
      tsLines = parseLcov(readFileSync(tsPath, 'utf8'));
    } catch (error) {
      problems.push(`invalid ts/lcov.info: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { problems, collectors, anchors, entries, tsLines };
}

/**
 * Finds the shard directories below `root`: every directory with a shard.json.
 * @param {string} root
 * @returns {string[]}
 */
function shardDirs(root) {
  /** @type {string[]} */
  const dirs = [];
  /** @param {string} dir */
  const visit = dir => {
    if (existsSync(join(dir, 'shard.json'))) {
      dirs.push(dir);
      return;
    }
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        visit(path);
      }
    }
  };
  visit(root);
  return dirs.sort();
}

/**
 * Reads every shard and checks it against the expected suites. Collection validity does not depend on
 * `--report-only`. A shard whose tests failed is still reported, but its problems do not fail the job.
 * @param {string} root
 * @param {string[]} suites
 * @param {string} indexHash
 * @returns {ShardSet}
 */
export function readShards(root, suites, indexHash) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, { record: ShardRecord, dir: string }[]>} */
  const bySuite = new Map();
  for (const dir of shardDirs(root)) {
    const record = /** @type {ShardRecord} */ (readJson(join(dir, 'shard.json')));
    bySuite.set(record.suite, [...(bySuite.get(record.suite) ?? []), { record, dir }]);
  }
  for (const suite of bySuite.keys()) {
    if (!suites.includes(suite)) {
      problems.push(`shard of unexpected suite ${suite}`);
    }
  }
  /** @type {Set<number>} */
  const anchors = new Set();
  /** @type {Set<number>} */
  const entries = new Set();
  /** @type {LineHits} */
  const tsLines = new Map();
  const shards = suites.map(suite => {
    const found = bySuite.get(suite) ?? [];
    if (found.length !== 1) {
      /** @type {ShardResult} */
      const result = {
        suite,
        testOutcome: 'missing',
        valid: false,
        problems: [found.length === 0 ? 'no shard record' : `${found.length} shard records`],
        collectors: [],
      };
      return result;
    }
    const [{ record, dir }] = found;
    const checked = checkShard(dir, indexHash);
    const valid = checked.problems.length === 0;
    if (valid) {
      checked.anchors.forEach(a => anchors.add(a));
      checked.entries.forEach(u => entries.add(u));
      mergeLineHits(tsLines, checked.tsLines);
    }
    /** @type {ShardResult} */
    const result = {
      suite,
      testOutcome: record.testOutcome === 'passed' ? 'passed' : 'failed',
      dir,
      valid,
      problems: checked.problems,
      collectors: checked.collectors,
    };
    return result;
  });
  return { shards, problems, anchors, entries, tsLines };
}
