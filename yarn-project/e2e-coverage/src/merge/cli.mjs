import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { changedLines, fileAt } from './diff.mjs';
import { parseGaps, writeGaps } from './gaps.mjs';
import { lineHitsToLcov, toLcov } from './lcov.mjs';
import { merge } from './merge.mjs';
import { annotations, renderComment, renderSummary } from './summary.mjs';

/**
 * @typedef {import('../coverage_index.js').CoverageIndex} CoverageIndex
 * @typedef {import('./merge.mjs').MergeReport} MergeReport
 */

/**
 * The expected suites: a file with one suite per line, or a comma-separated list.
 * @param {string} value
 * @returns {string[]}
 */
function readSuites(value) {
  const text = existsSync(value) ? readFileSync(value, 'utf8').replace(/\n/g, ',') : value;
  return text
    .split(',')
    .map(s => s.trim())
    .filter(s => s !== '');
}

/**
 * `merge`: combines the shards of one run, writes `lcov.info` (L1 and TS) and `report.json` to `--out`, the summary to
 * `--summary` or `$GITHUB_STEP_SUMMARY`, the PR comment to `--comment`, and annotations to stdout. Returns the exit
 * code.
 * @param {string[]} argv
 * @returns {number}
 */
export function runMergeCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      shards: { type: 'string' },
      index: { type: 'string' },
      suites: { type: 'string' },
      out: { type: 'string' },
      gaps: { type: 'string' },
      'report-only': { type: 'boolean', default: false },
      'diff-base': { type: 'string' },
      summary: { type: 'string' },
      comment: { type: 'string' },
      sha: { type: 'string' },
      'run-id': { type: 'string' },
      'run-url': { type: 'string' },
      root: { type: 'string' },
    },
  });
  if (!values.shards || !values.index || !values.suites || !values.out) {
    console.error('merge needs --shards, --index, --suites and --out');
    return 2;
  }
  const root = resolve(values.root ?? '.');
  const index = /** @type {CoverageIndex} */ (JSON.parse(readFileSync(values.index, 'utf8')));
  const gapsPath = values.gaps ? resolve(values.gaps) : undefined;
  const gaps = parseGaps(gapsPath && existsSync(gapsPath) ? readFileSync(gapsPath, 'utf8') : '');
  let diff;
  if (values['diff-base']) {
    const { mergeBase, lines } = changedLines(root, values['diff-base']);
    const baseGaps = gapsPath ? fileAt(root, mergeBase, relative(root, gapsPath)) : undefined;
    diff = { mergeBase, lines, baseGaps };
  }
  const { report, hits, tsLines } = merge({
    shardsDir: values.shards,
    index,
    suites: readSuites(values.suites),
    gaps,
    reportOnly: values['report-only'],
    diff,
  });
  mkdirSync(values.out, { recursive: true });
  writeFileSync(
    join(values.out, 'lcov.info'),
    toLcov(index, hits, report.collectionComplete) + lineHitsToLcov(tsLines, report.collectionComplete),
  );
  writeFileSync(join(values.out, 'report.json'), JSON.stringify(report, null, 2));
  const summary = renderSummary(report);
  const summaryPath = values.summary ?? process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, summary);
  } else {
    console.log(summary);
  }
  if (values.comment) {
    const { GITHUB_SHA, GITHUB_RUN_ID, GITHUB_SERVER_URL, GITHUB_REPOSITORY } = process.env;
    const runId = values['run-id'] ?? GITHUB_RUN_ID;
    const runUrl =
      values['run-url'] ??
      (GITHUB_SERVER_URL && GITHUB_REPOSITORY && runId
        ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${runId}`
        : undefined);
    const sha = values.sha ?? GITHUB_SHA;
    const commitUrl =
      GITHUB_SERVER_URL && GITHUB_REPOSITORY && sha
        ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/commit/${sha}`
        : undefined;
    writeFileSync(values.comment, renderComment(report, { sha, commitUrl, runId, runUrl }));
  }
  for (const line of annotations(report)) {
    console.log(line);
  }
  return report.exitCode;
}

/**
 * `write-gaps`: rebuilds the gap list from the `report.json` of several complete runs.
 * @param {string[]} argv
 * @returns {number}
 */
export function runWriteGapsCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { gaps: { type: 'string' } },
    allowPositionals: true,
  });
  if (!values.gaps || positionals.length === 0) {
    console.error('write-gaps needs --gaps and at least one report.json');
    return 2;
  }
  const reports = positionals.map(path => /** @type {MergeReport} */ (JSON.parse(readFileSync(path, 'utf8'))));
  const incomplete = positionals.filter((_, i) => reports[i].collectionFailures.length > 0 || !reports[i].testsPassed);
  if (incomplete.length > 0) {
    console.error(`these runs are not complete, so they cannot build the gap list: ${incomplete.join(', ')}`);
    return 1;
  }
  const current = parseGaps(existsSync(values.gaps) ? readFileSync(values.gaps, 'utf8') : '');
  writeFileSync(
    values.gaps,
    writeGaps(
      reports.map(r => r.units),
      current,
    ),
  );
  return 0;
}
