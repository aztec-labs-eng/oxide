import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import {
  type FrozenEntry,
  applyBackfill,
  assertBurnsUnchanged,
  frozenByPortal,
  parseFpcConfigReadings,
  planFpcFactoryBackfill,
  readingsByBeneficiary,
} from './backfill_fpc_factory.js';

const PORTAL = '0x1111111111111111111111111111111111111111';
const OTHER_PORTAL = '0x2222222222222222222222222222222222222222';
const FACTORY = '0x3333333333333333333333333333333333333333';
const OTHER_FACTORY = '0x4444444444444444444444444444444444444444';
const FPC = `0x${'aa'.repeat(32)}`;
const SOURCE = 'node https://example.invalid, block 21000000, 2026-09-16';

const burn = (over: Partial<FpcBeneficiaryBurn> = {}): FpcBeneficiaryBurn => ({
  portal: PORTAL,
  beneficiary: FPC,
  fpcFunder: '0x5555555555555555555555555555555555555555',
  version: 'v3',
  ...over,
});

const frozen = (over: Partial<FrozenEntry> = {}) =>
  frozenByPortal([{ portal: PORTAL, fpcBeneficiary: FPC, accountFactory: FACTORY, ...over }]);
const reading = (over: Record<string, string> = {}) =>
  readingsByBeneficiary([{ beneficiary: FPC, accountFactory: FACTORY, source: SOURCE, ...over }]);

describe('frozenByPortal', () => {
  it('refuses a document that names one portal twice', () => {
    expect(() => frozenByPortal([{ portal: PORTAL }, { portal: PORTAL.toUpperCase() }])).toThrow(/twice/);
  });
});

describe('readingsByBeneficiary', () => {
  it('refuses two readings of one beneficiary', () => {
    expect(() =>
      readingsByBeneficiary([
        { beneficiary: FPC, accountFactory: FACTORY, source: SOURCE },
        { beneficiary: FPC, accountFactory: OTHER_FACTORY, source: SOURCE },
      ]),
    ).toThrow(/twice/);
  });
});

describe('parseFpcConfigReadings', () => {
  it('accepts a well-formed reading', () => {
    expect(parseFpcConfigReadings([{ beneficiary: FPC, accountFactory: FACTORY, source: SOURCE }])).toHaveLength(1);
  });

  it('refuses a reading a reviewer cannot check', () => {
    expect(() => parseFpcConfigReadings([{ beneficiary: FPC, accountFactory: FACTORY, source: '  ' }])).toThrow(
      /a reading needs a source/,
    );
  });

  it('refuses a file that is not an array of readings', () => {
    expect(() => parseFpcConfigReadings({ beneficiary: FPC })).toThrow(/does not hold/);
  });

  it('refuses an address and a beneficiary that are not what they claim', () => {
    expect(() => parseFpcConfigReadings([{ beneficiary: FACTORY, accountFactory: FACTORY, source: SOURCE }])).toThrow(
      /32-byte hex/,
    );
    expect(() => parseFpcConfigReadings([{ beneficiary: FPC, accountFactory: 'zzz', source: SOURCE }])).toThrow(
      /must be an address/,
    );
  });
});

describe('assertBurnsUnchanged', () => {
  it('passes a record that did not change', () => {
    expect(() => assertBurnsUnchanged([burn()], [burn()])).not.toThrow();
  });

  // Another run may record a burn between the plan and the write, and the write replaces the whole record.
  it('refuses a record that gained a burn after the plan read it', () => {
    expect(() => assertBurnsUnchanged([burn()], [burn(), burn({ version: 'v4' })])).toThrow(/changed after this plan/);
  });
});

describe('planFpcFactoryBackfill', () => {
  it('resolves a burn whose FPC reading and published entry name one factory', () => {
    const b = burn();
    expect(planFpcFactoryBackfill([b], frozen(), reading())).toEqual({
      resolved: [{ burn: b, accountFactory: FACTORY, source: SOURCE }],
      unresolved: [],
    });
  });

  it('leaves a burn that already carries the factory the reading names', () => {
    expect(planFpcFactoryBackfill([burn({ accountFactory: FACTORY })], frozen(), reading())).toEqual({
      resolved: [],
      unresolved: [],
    });
  });

  // Missing evidence. The published entry alone says what the deploy recorded, not what the FPC configured.
  it('leaves a burn with no reading of its beneficiary', () => {
    expect(planFpcFactoryBackfill([burn()], frozen(), readingsByBeneficiary([])).unresolved[0].reason).toMatch(
      /no reading of/,
    );
  });

  it('leaves a burn whose portal no published entry names', () => {
    expect(planFpcFactoryBackfill([burn({ portal: OTHER_PORTAL })], frozen(), reading()).unresolved[0].reason).toMatch(
      /no published entry names portal/,
    );
  });

  // The entry must be the entry of this beneficiary, not merely of this portal.
  it('leaves a burn whose published entry names another beneficiary', () => {
    expect(
      planFpcFactoryBackfill([burn()], frozen({ fpcBeneficiary: `0x${'bb'.repeat(32)}` }), reading()).unresolved[0]
        .reason,
    ).toMatch(/says nothing about this beneficiary/);
  });

  it('leaves a burn whose reading and published entry disagree', () => {
    expect(
      planFpcFactoryBackfill([burn()], frozen({ accountFactory: OTHER_FACTORY }), reading()).unresolved[0].reason,
    ).toMatch(/but the published entry of portal/);
  });

  // A recorded factory is never rewritten, so a disagreement is reported rather than resolved.
  it('reports a recorded factory the reading contradicts', () => {
    expect(
      planFpcFactoryBackfill([burn({ accountFactory: OTHER_FACTORY })], frozen(), reading()).unresolved[0].reason,
    ).toMatch(/This pass changes no recorded factory/);
  });
});

describe('applyBackfill', () => {
  it('writes the resolved factory and leaves every other burn as recorded', () => {
    const resolved = burn();
    const untouched = burn({ portal: OTHER_PORTAL, version: 'v4', beneficiary: `0x${'cc'.repeat(32)}` });
    const burns = [resolved, untouched];
    expect(applyBackfill(burns, planFpcFactoryBackfill(burns, frozen(), reading()))).toEqual([
      { ...resolved, accountFactory: FACTORY },
      untouched,
    ]);
  });
});
