import { describe, expect, it } from '@jest/globals';

import { type RecoveryCatalog, ScenarioChecklist, requiredScenarios, selectReadPathRuns } from './scenarios.js';

const CATALOG: RecoveryCatalog = {
  'inter-rollup': [
    { name: 'frozen-notes', recovery: 'frozen-notes', amount: 10n, relayerTip: 1n, notes: 1 },
    { name: 'frozen-deposit', recovery: 'frozen-deposit', amount: 20n, relayerTip: 2n, readPaths: ['live-node'] },
  ],
  'intra-rollup': [],
};

describe('requiredScenarios', () => {
  it('takes every catalog row for every portal of the source', () => {
    const source = { kind: 'inter-rollup' as const, portals: ['dai', 'susds'] };
    const ids = requiredScenarios(source, 'live-node', CATALOG).map(s => s.id);
    expect(ids).toEqual(['dai-frozen-notes', 'dai-frozen-deposit', 'susds-frozen-notes', 'susds-frozen-deposit']);
  });

  it('takes a first-portal-only row for the first portal only', () => {
    const catalog: RecoveryCatalog = {
      'inter-rollup': [
        ...CATALOG['inter-rollup'],
        { ...CATALOG['inter-rollup'][0], name: 'once', firstPortalOnly: true },
      ],
      'intra-rollup': [],
    };
    const ids = requiredScenarios({ kind: 'inter-rollup', portals: ['dai', 'susds'] }, 'live-node', catalog).map(
      s => s.id,
    );
    expect(ids).toEqual([
      'dai-frozen-notes',
      'dai-frozen-deposit',
      'dai-once',
      'susds-frozen-notes',
      'susds-frozen-deposit',
    ]);
  });

  it('takes only the rows of the read path, and only the first portal for a snapshot run', () => {
    const source = { kind: 'inter-rollup' as const, portals: ['dai', 'susds'] };
    expect(requiredScenarios(source, 'snapshot', CATALOG).map(s => s.id)).toEqual(['dai-frozen-notes']);
  });

  it('fails for a kind that has no rows', () => {
    expect(() => requiredScenarios({ kind: 'intra-rollup', portals: ['dai'] }, 'live-node', CATALOG)).toThrow(
      /intra-rollup/,
    );
  });
});

describe('selectReadPathRuns', () => {
  it('selects every read path without a filter', () => {
    expect(selectReadPathRuns(undefined).map(r => r.readFrom)).toEqual(['live-node', 'snapshot']);
  });

  it('selects the named read paths', () => {
    expect(selectReadPathRuns('snapshot').map(r => r.readFrom)).toEqual(['snapshot']);
  });

  it('fails on a read path that the migration tests do not have', () => {
    expect(() => selectReadPathRuns('typo')).toThrow(/no read path typo/);
  });
});

describe('ScenarioChecklist', () => {
  const required = requiredScenarios({ kind: 'inter-rollup', portals: ['dai'] }, 'live-node', CATALOG);

  it('passes when every required scenario completed', () => {
    const checklist = new ScenarioChecklist(required);
    checklist.complete('dai-frozen-notes');
    checklist.complete('dai-frozen-deposit');
    expect(() => checklist.assertComplete()).not.toThrow();
  });

  it('names the scenarios that did not complete', () => {
    const checklist = new ScenarioChecklist(required);
    checklist.complete('dai-frozen-notes');
    expect(() => checklist.assertComplete()).toThrow(/did not complete: dai-frozen-deposit/);
  });

  it('refuses a scenario that is not required, or one that completes twice', () => {
    const checklist = new ScenarioChecklist(required);
    expect(() => checklist.complete('dai-teleport')).toThrow(/not a required scenario/);
    checklist.complete('dai-frozen-notes');
    expect(() => checklist.complete('dai-frozen-notes')).toThrow(/twice/);
  });
});
