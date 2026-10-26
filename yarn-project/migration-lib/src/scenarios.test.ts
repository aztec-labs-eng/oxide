import { describe, expect, it } from '@jest/globals';

import { RECOVERIES, type RecoveryCatalog, ScenarioChecklist, migrationPath, requiredScenarios } from './scenarios.js';

const CATALOG: RecoveryCatalog = {
  'inter-rollup': [
    { name: 'frozen-notes', recovery: 'frozen-notes', amount: 10n, relayerTip: 1n, notes: 1 },
    { name: 'frozen-deposit', recovery: 'frozen-deposit', amount: 20n, relayerTip: 2n },
  ],
  'intra-rollup': [],
};

describe('requiredScenarios', () => {
  it('takes every catalog row for every portal of the source', () => {
    const ids = requiredScenarios({ kind: 'inter-rollup', portals: ['dai', 'susds'], protocol: 1 }, CATALOG).map(
      s => s.id,
    );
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
    const ids = requiredScenarios({ kind: 'inter-rollup', portals: ['dai', 'susds'], protocol: 1 }, catalog).map(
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

  it('takes a direct row only for a source whose protocol can build it', () => {
    const catalog: RecoveryCatalog = {
      'inter-rollup': [
        ...CATALOG['inter-rollup'],
        { ...CATALOG['inter-rollup'][0], name: 'direct', migration: 'direct' },
      ],
      'intra-rollup': [],
    };
    const ids = (source: Parameters<typeof requiredScenarios>[0]) => requiredScenarios(source, catalog).map(s => s.id);
    expect(ids({ kind: 'inter-rollup', portals: ['dai'], protocol: 1 })).toEqual([
      'dai-frozen-notes',
      'dai-frozen-deposit',
    ]);
    expect(ids({ kind: 'inter-rollup', portals: ['dai'], protocol: 2 })).toEqual([
      'dai-frozen-notes',
      'dai-frozen-deposit',
      'dai-direct',
    ]);
    expect(ids({ kind: 'inter-rollup', portals: ['dai'], fromCheckout: true })).toContain('dai-direct');
  });

  it('requires direct migrations of the current-code source with no tip, and none of a v1 source', () => {
    const direct = (source: Parameters<typeof requiredScenarios>[0]) =>
      requiredScenarios(source, RECOVERIES)
        .filter(s => migrationPath(s) === 'direct')
        .map(s => `${s.id}:${s.recovery}:${s.relayerTip}`);
    // The second portal mirrors sUSDS: its subsidy pays in another token, so its migration cannot take a tip.
    expect(direct({ kind: 'inter-rollup', portals: ['dai', 'susds'], fromCheckout: true })).toEqual([
      'dai-frozen-notes-direct:frozen-notes:0',
      'dai-frozen-deposit-direct:frozen-deposit:0',
      'dai-frozen-notes-direct-record:frozen-notes:0',
      'susds-frozen-deposit-direct:frozen-deposit:0',
    ]);
    expect(direct({ kind: 'inter-rollup', portals: ['dai', 'susds'], protocol: 1 })).toEqual([]);
  });

  it('fails for a kind that has no rows', () => {
    expect(() => requiredScenarios({ kind: 'intra-rollup', portals: ['dai'], protocol: 1 }, CATALOG)).toThrow(
      /intra-rollup/,
    );
  });
});

describe('ScenarioChecklist', () => {
  const required = requiredScenarios({ kind: 'inter-rollup', portals: ['dai'], protocol: 1 }, CATALOG);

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
