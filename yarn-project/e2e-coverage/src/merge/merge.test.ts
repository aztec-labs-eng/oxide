import { describe, expect, it } from '@jest/globals';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CoverageIndex } from '../coverage_index.js';
import type { L1CollectorMeta } from '../l1/index_format.js';
import type { L2Meta } from '../l2/l2_format.js';
import { parseDiff } from './diff.mjs';
import { parseGaps, writeGaps } from './gaps.mjs';
import { lineHitsToLcov, mergeLineHits, parseLcov, toLcov } from './lcov.mjs';
import { merge } from './merge.mjs';
import { unitReports } from './status.mjs';
import { annotations, renderComment, renderSummary } from './summary.mjs';

const INDEX: CoverageIndex = {
  version: 4,
  hash: 'index-1',
  inputs: { forgeCache: '', noirArtifacts: '', config: '', externalProjects: '' },
  files: ['src/A.sol'],
  anchors: [
    [0, 10, 5, 3, 0],
    [0, 20, 5, 4, 0],
    [0, 30, 5, 5, 1],
    [0, 40, 5, 8, 0],
  ],
  units: [
    unit('src/A.sol:A.f()', 2, 6, [0, 1, 2]),
    unit('src/A.sol:A.g()', 7, 9, [3]),
    unit('src/A.sol:A.h()', 10, 11, []),
    { ...unit('src/A.sol:A.v()', 12, 13, []), gated: false },
  ],
  codes: [],
  externalTails: [],
  errors: [],
};

/** An external function whose dispatcher entry the index did not find, so an anchor that ran counts as reach. */
function unit(id: string, startLine: number, endLine: number, anchors: number[]): CoverageIndex['units'][number] {
  return {
    id,
    file: 0,
    contract: 'A',
    name: id,
    kind: 'function',
    visibility: 'external',
    startLine,
    endLine,
    gated: true,
    selector: '00000000',
    entries: 0,
    overrides: false,
    callers: [],
    anchors,
    statements: 1,
    unmappedStatements: 0,
  };
}

function collector(overrides: Partial<L1CollectorMeta> = {}): L1CollectorMeta {
  return {
    id: 'l1-0',
    rpcUrl: 'http://127.0.0.1:1/',
    complete: true,
    fromBlock: 5,
    toBlock: 9,
    blocksTraced: 5,
    txsSeen: 3,
    txsTraced: 2,
    bad: 0,
    unknownCode: 0,
    droppedHits: 0,
    clones: 0,
    ms: 10,
    slowestTxs: [],
    errors: [],
    ...overrides,
  };
}

interface ShardSpec {
  suite: string;
  outcome?: 'passed' | 'failed';
  anchors?: number[];
  collectors?: L1CollectorMeta[];
  indexHash?: string;
  noMeta?: boolean;
  noHits?: boolean;
  tsLcov?: string;
  noTs?: boolean;
  l2?: { units: string[]; meta?: Partial<L2Meta> };
}

const TS_LCOV = 'SF:yarn-project/x/src/a.ts\nDA:1,1\nDA:2,0\nLF:2\nLH:1\nend_of_record\n';

function shards(...specs: ShardSpec[]): string {
  const root = mkdtempSync(join(tmpdir(), 'e2e-coverage-merge-'));
  specs.forEach((spec, i) => {
    const dir = join(root, `e2e-coverage-shard-${i}`);
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'shard.json'),
      JSON.stringify({ suite: spec.suite, testOutcome: spec.outcome ?? 'passed' }),
    );
    if (!spec.noMeta) {
      writeFileSync(join(dir, 'l1-meta.json'), JSON.stringify({ collectors: spec.collectors ?? [collector()] }));
    }
    if (!spec.noTs) {
      mkdirSync(join(dir, 'ts'));
      writeFileSync(join(dir, 'ts', 'lcov.info'), spec.tsLcov ?? TS_LCOV);
    }
    if (spec.l2) {
      const meta: L2Meta = {
        complete: true,
        txsSent: 1,
        txsCounted: 1,
        txsNotCounted: 0,
        unknownCalls: 0,
        errors: [],
        ...spec.l2.meta,
      };
      writeFileSync(join(dir, 'l2-meta.json'), JSON.stringify(meta));
      writeFileSync(join(dir, 'l2-hits.json'), JSON.stringify({ indexHash: INDEX.hash, units: spec.l2.units }));
    }
    if (!spec.noHits) {
      writeFileSync(
        join(dir, 'l1-hits.json'),
        JSON.stringify({ indexHash: spec.indexHash ?? INDEX.hash, anchors: spec.anchors ?? [], entries: [] }),
      );
    }
  });
  return root;
}

const NO_GAPS = parseGaps('');

function run(dir: string, suites: string[], options: { gaps?: string; reportOnly?: boolean } = {}) {
  return merge({
    shardsDir: dir,
    index: INDEX,
    suites,
    gaps: parseGaps(options.gaps ?? ''),
    reportOnly: options.reportOnly ?? false,
  }).report;
}

const statusOf = (report: ReturnType<typeof run>, id: string) => report.units.find(u => u.id === id)?.status;

describe('unit status', () => {
  it('reads covered, partial, uncovered and unmapped from the anchors', () => {
    const byId = (hits: number[]) =>
      Object.fromEntries(unitReports(INDEX, new Set(hits), new Set()).map(u => [u.id, u]));
    expect(byId([0, 1])['src/A.sol:A.f()']).toMatchObject({ status: 'covered', unreachedLines: [] });
    expect(byId([0])['src/A.sol:A.f()']).toMatchObject({ status: 'partial', unreachedLines: [4] });
    expect(byId([2])['src/A.sol:A.f()']).toMatchObject({ status: 'partial', unreachedLines: [3, 4] });
    expect(byId([])['src/A.sol:A.f()']).toMatchObject({ status: 'uncovered', unreachedLines: [3, 4] });
    expect(byId([])['src/A.sol:A.h()'].status).toBe('unmapped');
  });
});

describe('reach', () => {
  // f and x are external with a dispatcher entry. g is internal and only f refers to it; k only g; h only x. o is an
  // override that only x refers to, and u is internal with no measured caller.
  const internal = { visibility: 'internal', selector: undefined };
  const units = [
    { ...unit('src/A.sol:A.f()', 2, 3, [0]), selector: '11111111', entries: 1 },
    { ...unit('src/A.sol:A.g()', 4, 5, [1]), ...internal, callers: [0] },
    { ...unit('src/A.sol:A.k()', 6, 7, [2]), ...internal, callers: [1] },
    { ...unit('src/A.sol:A.h()', 8, 9, [3]), ...internal, callers: [5] },
    { ...unit('src/A.sol:A.constructor()', 10, 11, [4]), kind: 'constructor' as const, selector: undefined },
    { ...unit('src/A.sol:A.x()', 12, 13, [5]), selector: '22222222', entries: 1 },
    { ...unit('src/A.sol:A.o()', 14, 15, [6]), ...internal, overrides: true, callers: [5] },
    { ...unit('src/A.sol:A.u()', 16, 17, [7]), ...internal, callers: [] },
  ];
  const index: CoverageIndex = {
    ...INDEX,
    anchors: [0, 1, 2, 3, 4, 5, 6, 7].map(i => [0, i * 10, 5, i + 2, 0]),
    units,
  };
  const statuses = (hits: number[], entries: number[]) =>
    unitReports(index, new Set(hits), new Set(entries)).map(u => `${u.id.slice('src/A.sol:A.'.length)} ${u.status}`);

  it('needs the entry of an external function, and a caller that ran for an internal one', () => {
    expect(statuses([0, 1, 2, 3, 4], [0])).toEqual([
      'f() covered',
      'g() covered',
      'k() covered',
      'h() uncovered',
      'constructor() covered',
      'x() uncovered',
      'o() uncovered',
      'u() uncovered',
    ]);
  });

  it('does not count an external function whose anchors ran without its entry, nor its callees', () => {
    expect(statuses([0, 1, 2], []).slice(0, 3)).toEqual(['f() uncovered', 'g() uncovered', 'k() uncovered']);
  });

  it('counts the anchors of an override or of a unit that no measured unit refers to', () => {
    expect(statuses([6, 7], []).slice(6)).toEqual(['o() covered', 'u() covered']);
  });

  it('counts an entry that ran for a unit with no anchors', () => {
    const noAnchors: CoverageIndex = { ...index, units: [{ ...units[0], anchors: [] }] };
    expect(unitReports(noAnchors, new Set(), new Set([0]))[0].status).toBe('covered');
    expect(unitReports(noAnchors, new Set(), new Set())[0].status).toBe('unmapped');
  });
});

describe('index format', () => {
  it('fails the run on an index of another format instead of reading it', () => {
    const old = { ...INDEX, version: 1 } as unknown as CoverageIndex;
    const report = merge({
      shardsDir: shards({ suite: 'a' }),
      index: old,
      suites: ['a'],
      gaps: NO_GAPS,
      reportOnly: true,
    }).report;
    expect(report.collectionFailures).toEqual([
      expect.stringMatching(/^index: index format 1, but this merge reads format 4/),
    ]);
    expect(report.exitCode).toBe(1);
  });
});

describe('collection validity', () => {
  it('merges the hits of valid shards', () => {
    const report = run(shards({ suite: 'a', anchors: [0, 1] }, { suite: 'b', anchors: [3] }), ['a', 'b'], {
      reportOnly: true,
    });
    expect(report.collectionFailures).toEqual([]);
    expect(statusOf(report, 'src/A.sol:A.f()')).toBe('covered');
    expect(statusOf(report, 'src/A.sol:A.g()')).toBe('covered');
  });

  it.each([
    ['a missing shard', [{ suite: 'a' }], /^b: no shard record$/],
    ['a duplicate shard', [{ suite: 'a' }, { suite: 'b' }, { suite: 'b' }], /^b: 2 shard records$/],
    ['an unexpected suite', [{ suite: 'a' }, { suite: 'b' }, { suite: 'c' }], /^shard of unexpected suite c$/],
    ['no meta', [{ suite: 'a' }, { suite: 'b', noMeta: true }], /^b: no l1-meta\.json$/],
    ['no hits', [{ suite: 'a' }, { suite: 'b', noHits: true }], /^b: no l1-hits\.json$/],
    ['no collector', [{ suite: 'a' }, { suite: 'b', collectors: [] }], /never wrapped its anvil/],
    [
      'an unfinished flush',
      [{ suite: 'a' }, { suite: 'b', collectors: [collector({ complete: false })] }],
      /did not finish/,
    ],
    ['bad frames', [{ suite: 'a' }, { suite: 'b', collectors: [collector({ bad: 1 })] }], /1 bad frames/],
    [
      'untraced blocks',
      [{ suite: 'a' }, { suite: 'b', collectors: [collector({ blocksTraced: 4 })] }],
      /traced 4 of 5 blocks/,
    ],
    [
      'a collector error',
      [{ suite: 'a' }, { suite: 'b', collectors: [collector({ errors: ['unmatched create: x'] })] }],
      /unmatched create/,
    ],
    ['another index', [{ suite: 'a' }, { suite: 'b', indexHash: 'index-0' }], /not index-1/],
    ['no TS coverage', [{ suite: 'a' }, { suite: 'b', noTs: true }], /^b: no ts\/lcov\.info$/],
  ] as [string, ShardSpec[], RegExp][])('fails the run on %s, even when report-only', (_, specs, message) => {
    const report = run(shards(...specs), ['a', 'b'], { reportOnly: true });
    expect(report.collectionFailures).toEqual([expect.stringMatching(message)]);
    expect(report.exitCode).toBe(1);
  });

  it.each([
    ['missing', undefined],
    ['invalid', { suite: 'b', noHits: true }],
    ['failed without data', { suite: 'b', outcome: 'failed', noHits: true }],
  ] as [string, ShardSpec | undefined][])('marks absent reach unknown with a %s shard', (_, other) => {
    const { report, hits, tsLines } = merge({
      shardsDir: shards({ suite: 'a', anchors: [0, 1] }, ...(other ? [other] : [])),
      index: INDEX,
      suites: ['a', 'b'],
      gaps: NO_GAPS,
      reportOnly: false,
      diff: {
        mergeBase: 'base',
        lines: new Map([
          ['src/A.sol', new Set([8])],
          ['yarn-project/x/src/a.ts', new Set([2])],
        ]),
        baseGaps: '',
      },
    });
    expect(report.collectionComplete).toBe(false);
    expect(statusOf(report, 'src/A.sol:A.f()')).toBe('covered');
    expect(report.units.find(u => u.id === 'src/A.sol:A.g()')).toMatchObject({
      status: 'unknown',
      unreachedLines: [],
    });
    expect(report.diff?.changedUnits).toEqual([]);
    expect(report.diff?.tsChanges).toEqual([]);
    expect(lineHitsToLcov(tsLines, report.collectionComplete)).not.toMatch(/DA:\d+,0/);
    expect(renderSummary(report)).toContain('Other TS reach is unknown');
    expect(report.gate.failures).toEqual([]);
    expect(annotations(report).some(line => line.startsWith('::warning'))).toBe(false);
    expect(renderSummary(report)).toContain('Unknown: collection is incomplete');
    expect(toLcov(INDEX, hits, report.collectionComplete)).not.toMatch(/DA:\d+,0/);
    expect(() => writeGaps([report.units], NO_GAPS)).toThrow('incomplete coverage');
  });

  it('marks partial coverage unknown when another shard is missing', () => {
    const report = run(shards({ suite: 'a', anchors: [0] }), ['a', 'b']);
    expect(report.units[0]).toMatchObject({ status: 'unknown', unreachedLines: [] });
  });

  it('reports a shard whose tests failed without failing the run, and does not enforce the gap list', () => {
    const report = run(shards({ suite: 'a' }, { suite: 'b', outcome: 'failed', noHits: true }), ['a', 'b']);
    expect(report.collectionFailures).toEqual([]);
    expect(report.testsPassed).toBe(false);
    expect(report.enforced).toBe(false);
    expect(report.exitCode).toBe(0);
    expect(renderSummary(report)).toContain('no data: the tests failed');
  });
});

describe('gap list', () => {
  const allHit = () => shards({ suite: 'a', anchors: [0, 1, 3] });

  it('requires every gated unit without an entry to be covered', () => {
    const report = run(allHit(), ['a']);
    expect(report.enforced).toBe(true);
    expect(report.gate.failures.map(f => `${f.unit} ${f.message}`)).toEqual([
      'src/A.sol:A.h() is unmapped, allowed covered',
    ]);
    expect(report.exitCode).toBe(1);
    expect(renderSummary(report)).toContain('### Gap list\n\n<details><summary>1 failures</summary>');
  });

  it('accepts a unit that is no worse than its entry, and gives a notice when it is better', () => {
    const gaps = ['src/A.sol:A.h() unmapped  # removed by the optimizer', 'src/A.sol:A.g() partial  # was flaky'].join(
      '\n',
    );
    const report = run(allHit(), ['a'], { gaps });
    expect(report.gate.failures).toEqual([]);
    expect(report.gate.notices.map(n => n.unit)).toEqual(['src/A.sol:A.g()']);
    expect(report.exitCode).toBe(0);
  });

  it('fails a unit that is worse than its entry', () => {
    const report = run(shards({ suite: 'a', anchors: [0] }), ['a'], {
      gaps: 'src/A.sol:A.h() unmapped  # removed\nsrc/A.sol:A.g() partial  # later',
    });
    expect(report.gate.failures.map(f => `${f.unit} ${f.message}`)).toEqual([
      'src/A.sol:A.f() is partial, allowed covered',
      'src/A.sol:A.g() is uncovered, allowed partial',
    ]);
  });

  it('pins a canary to its exact status', () => {
    const report = run(allHit(), ['a'], {
      gaps: 'src/A.sol:A.h() unmapped  # removed\nsrc/A.sol:A.f() partial  # canary: runs only on chain id 1',
    });
    expect(report.gate.failures.map(f => f.message)).toEqual(['canary is covered, pinned to partial']);
  });

  it('fails stale entries, entries for units that are not gated, and missing or TODO reasons', () => {
    const gaps = [
      'src/A.sol:A.h() unmapped',
      'src/A.sol:A.gone() uncovered  # renamed',
      'src/A.sol:A.v() uncovered  # a view',
      'src/A.sol:A.g() partial  # TODO: reason',
      'not a line',
    ].join('\n');
    const messages = run(allHit(), ['a'], { gaps }).gate.failures.map(f => f.message);
    expect(messages).toEqual([
      'gap list line 1: src/A.sol:A.h() needs a reason',
      'gap list line 4: src/A.sol:A.g() needs a reason',
      'gap list line 5: expected "<unit> <partial|uncovered|unmapped>  # <reason>"',
      'gap list line 2: no such unit; remove the entry',
      'gap list line 3: the unit is not gated; remove the entry',
    ]);
  });

  it('lists would-be failures but passes when report-only', () => {
    const report = run(allHit(), ['a'], { reportOnly: true });
    expect(report.enforced).toBe(false);
    expect(report.gate.failures).toHaveLength(1);
    expect(report.exitCode).toBe(0);
    expect(annotations(report)).toEqual([]);
    expect(renderSummary(report)).not.toContain('### Gap list');
  });
});

describe('writeGaps', () => {
  it('keeps the worst status and existing reasons, marks unstable units, and asks for new reasons', () => {
    const runA = unitReports(INDEX, new Set([0, 1, 3]), new Set());
    const runB = unitReports(INDEX, new Set([0, 3]), new Set());
    const current = parseGaps(
      'src/A.sol:A.h() unmapped  # removed by the optimizer\nsrc/A.sol:A.g() partial  # canary: pin',
    );
    const text = writeGaps([runA, runB], current);
    const entries = text.split('\n').filter(l => l.startsWith('src/'));
    expect(entries).toEqual([
      'src/A.sol:A.f() partial  # unstable: covered, partial',
      'src/A.sol:A.g() partial  # canary: pin',
      'src/A.sol:A.h() unmapped  # removed by the optimizer',
    ]);
    const fresh = writeGaps([unitReports(INDEX, new Set([3]), new Set())], NO_GAPS);
    expect(fresh).toContain('src/A.sol:A.f() uncovered  # TODO: reason');
    expect(parseGaps(fresh).problems).toEqual([
      'gap list line 10: src/A.sol:A.f() needs a reason',
      'gap list line 11: src/A.sol:A.h() needs a reason',
    ]);
  });
});

describe('diff section', () => {
  it('parses changed lines, marking the line before a pure deletion', () => {
    const lines = parseDiff(
      [
        'diff --git a/src/A.sol b/src/A.sol',
        '--- a/src/A.sol',
        '+++ b/src/A.sol',
        '@@ -3 +3 @@',
        '@@ -10,2 +11,0 @@',
        '@@ -20,0 +21,2 @@',
        '+++ /dev/null',
      ].join('\n'),
    );
    expect([...lines.get('src/A.sol')!]).toEqual([3, 11, 21, 22]);
  });

  it('lists changed units that are not fully reached, and gap entries the change adds or loosens', () => {
    const report = merge({
      shardsDir: shards({ suite: 'a', anchors: [0, 3] }),
      index: INDEX,
      suites: ['a'],
      gaps: parseGaps('src/A.sol:A.h() unmapped  # removed\nsrc/A.sol:A.f() uncovered  # later'),
      reportOnly: true,
      diff: {
        mergeBase: 'abc',
        lines: new Map([['src/A.sol', new Set([4, 8, 11])]]),
        baseGaps: 'src/A.sol:A.f() partial  # later',
      },
    }).report;
    expect(report.diff?.changedUnits.map(u => `${u.id} ${u.status} ${u.unreachedLines}`)).toEqual([
      'src/A.sol:A.f() partial 4',
      'src/A.sol:A.h() unmapped ',
    ]);
    expect(report.diff?.gapChanges).toEqual([
      { unit: 'src/A.sol:A.h()', status: 'unmapped', reason: 'removed' },
      { unit: 'src/A.sol:A.f()', status: 'uncovered', reason: 'later', from: 'partial' },
    ]);
    expect(annotations(report)).toEqual([
      '::warning file=src/A.sol,line=2,title=E2E reach::src/A.sol:A.f() is partial; lines 4 did not run',
      '::warning file=src/A.sol,line=10,title=E2E reach::src/A.sol:A.h() is unmapped',
    ]);
    const summary = renderSummary(report);
    expect(summary).toContain('Changed functions that the e2e suites do not fully reach');
    expect(summary).toContain('loosened from partial');
  });

  it('renders the whole summary of a change', () => {
    expect(renderSummary(changedReport()).split('\n')).toEqual([
      '## E2E reach coverage (L1)',
      '',
      '| Functions | Count | Percent |',
      '|---|---|---|',
      '| Covered: every mapped anchor ran | 1 | 33.3% |',
      '| Partial: reached, some anchors did not run (inferred) | 1 | 33.3% |',
      '| Uncovered: no mapped anchor ran | 0 | 0.0% |',
      '| Unknown: collection is incomplete | 0 | 0.0% |',
      '| Unmapped: no anchors, no evidence either way | 1 | 33.3% |',
      '',
      'Not counted: 1 external or public view and pure functions, because the collector does not see `eth_call`.',
      '',
      '### Collection',
      '',
      '1 of 1 shards are valid.',
      '',
      '### Changed functions that the e2e suites do not fully reach',
      '',
      'Compared with `abc`.',
      '',
      '| Function | Status | Unreached lines | Unmapped statements |',
      '|---|---|---|---|',
      '| `src/A.sol:A.f()` | partial | 4 |  |',
      '| `src/A.sol:A.h()` | unmapped |  |  |',
      '',
      'Changed TS lines that no suite runs:',
      '',
      '| File | Lines |',
      '|---|---|',
      '| `yarn-project/x/src/a.ts` | 2 |',
      '',
      'Gap-list entries that this change adds or loosens:',
      '',
      '- `src/A.sol:A.h()` unmapped (added): removed',
      '- `src/A.sol:A.f()` uncovered (loosened from partial): later',
      '',
      '<details><summary>Partial functions (1)</summary>',
      '',
      '- `src/A.sol:A.f()`: lines 4 did not run',
      '',
      '</details>',
      '',
      '<details><summary>Unmapped functions (1)</summary>',
      '',
      '- `src/A.sol:A.h()` (src/A.sol:10)',
      '',
      '</details>',
      '',
      '## E2E reach coverage (TS)',
      '',
      '1 files, 1 of 2 lines run (50.0%). 0 files run no line.',
      '',
      '',
    ]);
  });
});

describe('PR comment', () => {
  const RUN = {
    sha: '0123456789abcdef',
    commitUrl: 'https://github.com/o/r/commit/0123456789abcdef',
    runId: '7',
    runUrl: 'https://github.com/o/r/actions/runs/7',
  };

  it('gives the verdict, the changed code and the totals', () => {
    expect(renderComment(changedReport(), RUN).split('\n')).toEqual([
      '<!-- e2e-reach-coverage run=7 -->',
      '## E2E reach coverage',
      '',
      'Measured on [`0123456789ab`](https://github.com/o/r/commit/0123456789abcdef).',
      '',
      '1 of 1 shards are valid.',
      '',
      '### Changed code that the e2e suites do not fully reach',
      '',
      'Compared with `abc`.',
      '',
      '| Function | Status | Unreached lines | Unmapped statements |',
      '|---|---|---|---|',
      '| `src/A.sol:A.f()` | partial | 4 |  |',
      '| `src/A.sol:A.h()` | unmapped |  |  |',
      '',
      'Changed TS lines that no suite runs:',
      '',
      '| File | Lines |',
      '|---|---|',
      '| `yarn-project/x/src/a.ts` | 2 |',
      '',
      'Gap-list entries that this change adds or loosens:',
      '',
      '- `src/A.sol:A.h()` unmapped (added): removed',
      '- `src/A.sol:A.f()` uncovered (loosened from partial): later',
      '',
      '### Totals',
      '',
      '- Solidity: 1 of 3 functions covered (33.3%), 1 partial, 0 uncovered, 1 unmapped.',
      '- TS: 1 of 2 lines ran (50.0%), in 1 files.',
      '',
      'The [run summary](https://github.com/o/r/actions/runs/7) has the full lists.',
      '',
    ]);
  });

  it('names the commit without links when it has no URLs', () => {
    const text = renderComment(changedReport(), { sha: '0123456789abcdef' });
    expect(text).toContain('Measured on `0123456789ab`.');
    expect(text).toContain('The run summary has the full lists.');
  });

  it('says when the change has no gaps, and when no comparison was requested', () => {
    expect(renderComment(changedReport('none'), RUN)).toContain('No changed-code coverage gaps. Compared with `abc`.');
    expect(renderComment(changedReport('absent'), RUN)).toContain('Changed-code comparison not requested.');
  });

  it('rounds a percent down, so a part that is less than the total does not show as 100%', () => {
    const text = (ts: { path: string; lines: number; hit: number }[]) => renderComment({ ...changedReport(), ts }, RUN);
    expect(text([{ path: 'a.ts', lines: 1000, hit: 999 }])).toContain(
      '- TS: 999 of 1000 lines ran (99.9%), in 1 files.',
    );
    expect(text([])).toContain('- TS: 0 of 0 lines ran (n/a), in 0 files.');
  });

  it('says when some suites failed', () => {
    const report = run(shards({ suite: 'a', anchors: [0, 3], outcome: 'failed' }), ['a'], { reportOnly: true });
    expect(renderComment(report, RUN)).toContain('**Some suites failed. The report below is incomplete.**');
  });

  it('lists the shards that are not valid', () => {
    const report = run(shards({ suite: 'a', noHits: true }), ['a'], { reportOnly: true });
    const text = renderComment(report, RUN);
    expect(text).toContain('**The collection is not valid. The report below is incomplete.**');
    expect(text).toContain('0 of 1 shards are valid.');
    expect(text).toContain('| a | passed |');
  });

  it('escapes a pipe in a table cell', () => {
    const report = run(shards({ suite: 'a', collectors: [collector({ errors: ['rpc | down'] })] }), ['a'], {
      reportOnly: true,
    });
    expect(renderComment(report, RUN)).toContain('| a | passed | l1-0: rpc \\| down |');
    expect(renderSummary(report)).toContain('| a | passed | l1-0: rpc \\| down |');
  });

  it('gives counts in place of the changed-code tables when the comment is too long', () => {
    const report = changedReport();
    const unit = report.diff!.changedUnits[0];
    const changedUnits = Array.from({ length: 3000 }, (_, i) => ({ ...unit, id: `src/A.sol:A.f${i}()` }));
    const text = renderComment({ ...report, diff: { ...report.diff!, changedUnits } }, RUN);
    expect(text.length).toBeLessThanOrEqual(60_000);
    expect(text).toContain('The tables are too long for a comment: 3000 changed functions, 1 changed TS files');
    expect(text).not.toContain('src/A.sol:A.f0()');
  });

  it('cuts a comment that is still too long', () => {
    const report = changedReport();
    const collectionFailures = Array.from({ length: 5000 }, (_, i) => `run problem ${i} `.repeat(4));
    const text = renderComment({ ...report, collectionFailures }, RUN);
    expect(text.startsWith('<!-- e2e-reach-coverage run=7 -->')).toBe(true);
    expect(text.length).toBeLessThan(65_536);
    expect(text.endsWith('\n\n…\n')).toBe(true);
  });
});

/** A report of one suite whose diff changes Solidity units, TS lines and the gap list. */
function changedReport(diff: 'changes' | 'none' | 'absent' = 'changes') {
  const lines: [string, Set<number>][] = [
    ['src/A.sol', new Set([4, 8, 11])],
    ['yarn-project/x/src/a.ts', new Set([1, 2])],
  ];
  const gaps = 'src/A.sol:A.h() unmapped  # removed\nsrc/A.sol:A.f() uncovered  # later';
  return merge({
    shardsDir: shards({ suite: 'a', anchors: [0, 3] }),
    index: INDEX,
    suites: ['a'],
    gaps: parseGaps(gaps),
    reportOnly: true,
    diff:
      diff === 'absent'
        ? undefined
        : {
            mergeBase: 'abc',
            lines: new Map(diff === 'changes' ? lines : []),
            baseGaps: diff === 'changes' ? 'src/A.sol:A.f() partial  # later' : gaps,
          },
  }).report;
}

describe('Noir entrypoints', () => {
  const L2_INDEX: CoverageIndex = {
    ...INDEX,
    l2: {
      contracts: [{ name: 'T', artifact: 'noir/t.json', classId: '0x1', publicSelectors: {} }],
      units: [
        { id: 'noir:T.a', contract: 'T', name: 'a', kind: 'private', gated: true },
        { id: 'noir:T.b', contract: 'T', name: 'b', kind: 'utility', gated: true },
        { id: 'noir:T.v', contract: 'T', name: 'v', kind: 'public', gated: false },
      ],
      notApplicable: ['direct'],
    },
  };
  const runL2 = (dir: string, suites: string[], gaps = '') =>
    merge({ shardsDir: dir, index: L2_INDEX, suites, gaps: parseGaps(gaps), reportOnly: false }).report;

  it('reads a reached entrypoint as covered and the rest as uncovered; a direct suite needs no L2 data', () => {
    const report = runL2(
      shards({ suite: 'a', anchors: [0, 1, 3], l2: { units: ['noir:T.a'] } }, { suite: 'direct', anchors: [3] }),
      ['a', 'direct'],
      'src/A.sol:A.h() unmapped  # removed',
    );
    expect(report.collectionFailures).toEqual([]);
    expect(statusOf(report, 'noir:T.a')).toBe('covered');
    expect(statusOf(report, 'noir:T.b')).toBe('uncovered');
    expect(report.gate.failures.map(f => `${f.unit} ${f.message}`)).toEqual(['noir:T.b is uncovered, allowed covered']);
    expect(annotations(report)).toEqual(['::error title=E2E gap list::noir:T.b is uncovered, allowed covered']);
    expect(renderSummary(report)).toContain('1 of 2 entrypoints ran (50.0%). Not counted: 1 public view functions.');
  });

  it.each([
    ['no L2 data', { suite: 'a' }, /^a: no l2-meta\.json or l2-hits\.json/],
    ['an unresolved flush', { suite: 'a', l2: { units: [], meta: { complete: false } } }, /flushL2 did not run/],
    ['an L2 error', { suite: 'a', l2: { units: [], meta: { errors: ['flush: down'] } } }, /l2: flush: down/],
  ] as [string, ShardSpec, RegExp][])('fails the run on %s for a suite where Noir applies', (_, spec, message) => {
    const report = runL2(shards(spec, { suite: 'direct' }), ['a', 'direct']);
    expect(report.collectionFailures).toEqual([expect.stringMatching(message)]);
  });
});

describe('TS report', () => {
  it('lists the TS files that run no line, and the changed TS lines that did not run', () => {
    const never = 'SF:yarn-project/x/src/never.ts\nDA:1,0\nDA:2,0\nLF:2\nLH:0\nend_of_record\n';
    const report = merge({
      shardsDir: shards({ suite: 'a', tsLcov: TS_LCOV + never }, { suite: 'b', tsLcov: TS_LCOV }),
      index: INDEX,
      suites: ['a', 'b'],
      gaps: NO_GAPS,
      reportOnly: true,
      diff: {
        mergeBase: 'abc',
        lines: new Map([
          ['yarn-project/x/src/a.ts', new Set([1, 2, 3])],
          ['yarn-project/x/src/never.ts', new Set([2])],
        ]),
        baseGaps: undefined,
      },
    }).report;
    expect(report.ts).toEqual([
      { path: 'yarn-project/x/src/a.ts', lines: 2, hit: 1 },
      { path: 'yarn-project/x/src/never.ts', lines: 2, hit: 0 },
    ]);
    expect(report.diff?.tsChanges).toEqual([
      { path: 'yarn-project/x/src/a.ts', unhitLines: [2], loaded: true },
      { path: 'yarn-project/x/src/never.ts', unhitLines: [2], loaded: false },
    ]);
    const summary = renderSummary(report);
    expect(summary).toContain('Files that run no line (1)');
    expect(summary).toContain('(no suite loads the file)');
  });

  it.each([
    '',
    'SF:a.ts\nDA:1,1\n',
    'SF:a.ts\nDA:1,1\nSF:b.ts\nDA:2,0\nLF:1\nLH:0\nend_of_record\n',
    'SF:a.ts\nDA:1,nope\nLF:1\nLH:0\nend_of_record\n',
    'SF:a.ts\nDA:1,-1\nLF:1\nLH:0\nend_of_record\n',
    'SF:a.ts\nDA:1,1\nLF:2\nLH:1\nend_of_record\n',
    'SF:a.ts\nDA:1,1\nend_of_record\n',
    'SF:a.ts\nLF:0\nLH:0\nend_of_record\n',
    TS_LCOV + 'SF:b.ts\nDA:1,1\n',
  ])('rejects incomplete or malformed TS coverage: %j', tsLcov => {
    const report = run(shards({ suite: 'a', tsLcov }), ['a'], { reportOnly: true });
    expect(report.exitCode).toBe(1);
    expect(report.collectionComplete).toBe(false);
    expect(report.collectionFailures).toEqual([expect.stringContaining('invalid ts/lcov.info')]);
    expect(report.ts).toEqual([]);
  });

  it('accepts complete records with zero hits and empty source files', () => {
    const tsLcov = 'SF:a.ts\nDA:1,0\nLF:1\nLH:0\nend_of_record\n' + 'SF:types.ts\nLF:0\nLH:0\nend_of_record\n';
    expect(run(shards({ suite: 'a', tsLcov }), ['a'], { reportOnly: true }).collectionComplete).toBe(true);
  });

  it('merges lcov line hits', () => {
    const merged = parseLcov(TS_LCOV);
    mergeLineHits(merged, parseLcov('SF:yarn-project/x/src/a.ts\nDA:2,3\nLF:1\nLH:1\nend_of_record\n'));
    expect(lineHitsToLcov(merged)).toBe('SF:yarn-project/x/src/a.ts\nDA:1,1\nDA:2,3\nLF:2\nLH:2\nend_of_record\n');
  });
});

describe('toLcov', () => {
  it('writes one DA line per anchor line', () => {
    expect(toLcov(INDEX, new Set([0, 2]))).toBe(
      'SF:src/A.sol\nDA:3,1\nDA:4,0\nDA:5,1\nDA:8,0\nLF:4\nLH:2\nend_of_record\n',
    );
  });
});
