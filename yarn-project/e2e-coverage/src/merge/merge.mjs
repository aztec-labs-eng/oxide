import { evaluateGaps, parseGaps } from './gaps.mjs';
import { readShards } from './shards.mjs';
import { STATUS_ORDER, l2UnitReports, unitReports } from './status.mjs';

/** The index format this merge reads: `INDEX_VERSION` in `src/coverage_index.ts`. */
const INDEX_VERSION = 4;

/**
 * @typedef {import('../coverage_index.js').CoverageIndex} CoverageIndex
 * @typedef {import('./status.mjs').UnitReport} UnitReport
 * @typedef {import('./gaps.mjs').GapList} GapList
 * @typedef {import('./gaps.mjs').GapFinding} GapFinding
 * @typedef {import('./shards.mjs').ShardResult} ShardResult
 * @typedef {import('./lcov.mjs').LineHits} LineHits
 * @typedef {object} TsFile
 * @property {string} path
 * @property {number} lines Lines with code.
 * @property {number} hit Lines that ran.
 * @typedef {object} TsChange
 * @property {string} path
 * @property {number[]} unhitLines Changed lines with code that did not run.
 * @property {boolean} loaded False when no line of the file ran.
 * @typedef {object} GapChange
 * @property {string} unit
 * @property {string} status
 * @property {string} reason
 * @property {string} [from] The status the base allowed, for a loosened entry.
 * @typedef {object} DiffInput
 * @property {string} mergeBase
 * @property {Map<string, Set<number>>} lines Changed lines per repo-relative path.
 * @property {string | undefined} baseGaps The gap list at the merge base.
 * @typedef {object} DiffReport
 * @property {string} mergeBase
 * @property {UnitReport[]} changedUnits Changed gated units that are not covered or have unmapped statements.
 * @property {GapChange[]} gapChanges Gap-list entries that the diff adds or loosens.
 * @property {TsChange[]} tsChanges Changed TS files with changed lines that did not run.
 * @typedef {object} MergeReport
 * @property {string} indexHash
 * @property {ShardResult[]} shards
 * @property {string[]} collectionFailures Problems that make this run's data not valid.
 * @property {boolean} collectionComplete True when every expected shard has valid data and the index is valid.
 * @property {boolean} testsPassed
 * @property {boolean} enforced True when the gap list decides the verdict.
 * @property {UnitReport[]} units
 * @property {{ failures: GapFinding[], notices: GapFinding[] }} gate
 * @property {TsFile[]} ts The TS files of the report, which is not gated.
 * @property {DiffReport} [diff]
 * @property {number} exitCode
 */

/**
 * @param {UnitReport[]} units
 * @param {GapList} gaps
 * @param {LineHits} tsLines
 * @param {DiffInput} diff
 * @returns {DiffReport}
 */
function diffReport(units, gaps, tsLines, diff) {
  const changedUnits = units.filter(unit => {
    const lines = diff.lines.get(unit.file);
    const touched = !!lines && [...lines].some(n => n >= unit.startLine && n <= unit.endLine);
    return (
      touched && unit.gated && unit.status !== 'unknown' && (unit.status !== 'covered' || unit.unmappedStatements > 0)
    );
  });
  const base = parseGaps(diff.baseGaps ?? '').entries;
  /** @type {GapChange[]} */
  const gapChanges = [];
  for (const entry of gaps.entries.values()) {
    const old = base.get(entry.unit);
    if (!old) {
      gapChanges.push({ unit: entry.unit, status: entry.status, reason: entry.reason });
    } else if (STATUS_ORDER[entry.status] > STATUS_ORDER[old.status]) {
      gapChanges.push({ unit: entry.unit, status: entry.status, reason: entry.reason, from: old.status });
    }
  }
  /** @type {TsChange[]} */
  const tsChanges = [];
  for (const [path, changed] of diff.lines) {
    const lines = tsLines.get(path);
    if (!lines) {
      continue;
    }
    const unhitLines = [...changed].filter(n => lines.get(n) === 0).sort((a, b) => a - b);
    if (unhitLines.length > 0) {
      tsChanges.push({ path, unhitLines, loaded: [...lines.values()].some(count => count > 0) });
    }
  }
  return { mergeBase: diff.mergeBase, changedUnits, gapChanges, tsChanges };
}

/**
 * Merges the shards of one CI run and decides the verdict. Collection validity is always checked: a missing shard, or
 * a shard whose tests passed but whose data is not valid, fails the run. The gap list decides the verdict only when
 * the collection is valid, every suite passed, and `reportOnly` is false.
 * @param {object} input
 * @param {string} input.shardsDir
 * @param {CoverageIndex} input.index
 * @param {string[]} input.suites
 * @param {GapList} input.gaps
 * @param {boolean} input.reportOnly
 * @param {DiffInput} [input.diff]
 * @returns {{ report: MergeReport, hits: Set<number>, tsLines: LineHits }}
 */
export function merge({ shardsDir, index, suites, gaps, reportOnly, diff }) {
  if (index.version !== INDEX_VERSION) {
    const found = `index format ${index.version}, but this merge reads format ${INDEX_VERSION}`;
    const hint = 'rebuild it with `e2e_coverage.mjs index --force` and rerun the suites';
    return merge({
      shardsDir,
      index: { ...index, version: INDEX_VERSION, units: [], anchors: [], l2: undefined, errors: [`${found}; ${hint}`] },
      suites,
      gaps,
      reportOnly,
      diff,
    });
  }
  const shardSet = readShards(shardsDir, suites, index);
  const collectionFailures = [
    ...index.errors.map(e => `index: ${e}`),
    ...shardSet.problems,
    ...shardSet.shards
      .filter(s => !s.valid && s.testOutcome !== 'failed')
      .map(s => `${s.suite}: ${s.problems.join('; ')}`),
  ];
  const testsPassed = shardSet.shards.every(s => s.testOutcome === 'passed');
  const units = [
    ...unitReports(index, shardSet.anchors, shardSet.entries),
    ...(index.l2 ? l2UnitReports(index.l2, shardSet.l2Units) : []),
  ];
  const ts = [...shardSet.tsLines]
    .map(([path, lines]) => ({ path, lines: lines.size, hit: [...lines.values()].filter(c => c > 0).length }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const collectionComplete = collectionFailures.length === 0 && shardSet.shards.every(s => s.valid);
  if (!collectionComplete) {
    for (const unit of units) {
      if (unit.status !== 'covered') {
        unit.status = 'unknown';
        unit.unreachedLines = [];
      }
    }
  }
  const gate = evaluateGaps(units, gaps);
  const enforced = !reportOnly && collectionFailures.length === 0 && testsPassed;
  const exitCode = collectionFailures.length > 0 || (enforced && gate.failures.length > 0) ? 1 : 0;
  /** @type {MergeReport} */
  const report = {
    indexHash: index.hash,
    shards: shardSet.shards,
    collectionFailures,
    collectionComplete,
    testsPassed,
    enforced,
    units,
    gate,
    ts,
    diff: diff ? diffReport(units, gaps, collectionComplete ? shardSet.tsLines : new Map(), diff) : undefined,
    exitCode,
  };
  return { report, hits: shardSet.anchors, tsLines: shardSet.tsLines };
}
