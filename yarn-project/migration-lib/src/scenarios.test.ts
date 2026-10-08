import { describe, expect, it } from '@jest/globals';

import { type RecoveryCatalog, ScenarioLedger, requiredScenarios } from './scenarios.js';

const CATALOG: RecoveryCatalog = {
  'inter-rollup': [
    { name: 'frozen-notes', recovery: 'frozen-notes', amount: 10n, relayerTip: 1n, notes: 1 },
    { name: 'frozen-deposit', recovery: 'frozen-deposit', amount: 20n, relayerTip: 2n },
  ],
  'intra-rollup': [],
};

describe('requiredScenarios', () => {
  it('takes every catalog row for every portal of the source', () => {
    const ids = requiredScenarios({ kind: 'inter-rollup', portals: ['dai', 'susds'] }, CATALOG).map(s => s.id);
    expect(ids).toEqual(['dai-frozen-notes', 'dai-frozen-deposit', 'susds-frozen-notes', 'susds-frozen-deposit']);
  });

  it('fails for a kind that has no rows', () => {
    expect(() => requiredScenarios({ kind: 'intra-rollup', portals: ['dai'] }, CATALOG)).toThrow(/intra-rollup/);
  });
});

describe('ScenarioLedger', () => {
  const required = requiredScenarios({ kind: 'inter-rollup', portals: ['dai'] }, CATALOG);

  it('passes when every required scenario completed', () => {
    const ledger = new ScenarioLedger(required);
    ledger.complete('dai-frozen-notes');
    ledger.complete('dai-frozen-deposit');
    expect(() => ledger.assertComplete()).not.toThrow();
  });

  it('names the scenarios that did not complete', () => {
    const ledger = new ScenarioLedger(required);
    ledger.complete('dai-frozen-notes');
    expect(() => ledger.assertComplete()).toThrow(/did not complete: dai-frozen-deposit/);
  });

  it('refuses a scenario that is not required, or one that completes twice', () => {
    const ledger = new ScenarioLedger(required);
    expect(() => ledger.complete('dai-teleport')).toThrow(/not a required scenario/);
    ledger.complete('dai-frozen-notes');
    expect(() => ledger.complete('dai-frozen-notes')).toThrow(/twice/);
  });
});
