import { describe, expect, it } from '@jest/globals';

import { teardownBlockers } from './version_liveness.js';

const POOL = '0x00000000000000000000000000000000000000A1';
const PORTAL = '0x00000000000000000000000000000000000000B2';
const V9 = { version: 'v9', pool: POOL, portal: PORTAL };
const none = { manifestPortals: [], manifestLabels: [] };

describe('teardownBlockers', () => {
  it('blocks a version whose pool the resolver record names', () => {
    const blockers = teardownBlockers({ ...none, resolverRecordPool: POOL }, V9);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatch(/resolver record names its pool .*07-resolver-cutover/);
  });

  it('blocks a version whose portal the published manifest lists', () => {
    const blockers = teardownBlockers({ ...none, manifestPortals: ['0x1', PORTAL], manifestLabels: ['v8', 'v9'] }, V9);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatch(new RegExp(`manifest lists its portal ${PORTAL}.*05-manifest --remove ${PORTAL}`));
  });

  it('blocks a version whose label the manifest lists when its own records name no portal', () => {
    const blockers = teardownBlockers({ ...none, manifestLabels: ['v9'] }, { version: 'v9' });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatch(/labelled 'v9' and this version records no portal/);
    expect(teardownBlockers({ ...none, manifestPortals: ['0x1'], manifestLabels: ['v9'] }, V9)[0]).toMatch(
      new RegExp(`labelled 'v9' and this version records portal ${PORTAL}`),
    );
  });

  it('reports both blockers when routing and publication both bind users to the version', () => {
    expect(
      teardownBlockers({ resolverRecordPool: POOL, manifestPortals: [PORTAL], manifestLabels: ['v9'] }, V9),
    ).toHaveLength(2);
  });

  it('compares addresses without regard to case', () => {
    const live = {
      resolverRecordPool: POOL.toLowerCase(),
      manifestPortals: [PORTAL.toLowerCase()],
      manifestLabels: [],
    };
    expect(teardownBlockers(live, { ...V9, pool: POOL.toUpperCase().replace('0X', '0x') })).toHaveLength(2);
  });

  it('passes a version that nothing routes to or advertises, and a version with no recorded tuple', () => {
    expect(
      teardownBlockers(
        {
          resolverRecordPool: '0x00000000000000000000000000000000000000C3',
          manifestPortals: ['0x4'],
          manifestLabels: ['v8'],
        },
        V9,
      ),
    ).toEqual([]);
    expect(
      teardownBlockers(
        { resolverRecordPool: POOL, manifestPortals: [PORTAL], manifestLabels: ['v8'] },
        { version: 'v9' },
      ),
    ).toEqual([]);
    expect(teardownBlockers(none, V9)).toEqual([]);
  });
});
