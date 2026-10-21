import { describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type L2Checks, publishAndSaveEvents } from './handler.js';
import type { ClaimedWithdrawal, EventScanEnd, EventStateStore, L1EventStats } from './l1_events.js';
import { PORTAL, entry, manifestOf } from './test_helpers.js';
import type { UnclaimedWithdrawals } from './withdrawals.js';

describe('publishAndSaveEvents', () => {
  it('saves the events after it publishes the metrics when every connected label has a result', async () => {
    const { calls, saved } = await publishAndSave(events('finalized'), checkedWithdrawals());

    expect(calls).toEqual(['publish 0', 'save']);
    expect(saved?.deferredClaims).toEqual([]);
  });

  it('saves the events and defers the claims of a connected label whose withdrawal check fails', async () => {
    const { calls, saved } = await publishAndSave(events('finalized'), undefined);

    expect(calls).toEqual(['publish undefined', 'save']);
    expect(saved?.deferredClaims).toEqual([{ portal: PORTAL, id: '0xaa', attempts: 1 }]);
  });

  it.each([
    ['the whole nodes check fails', { name: 'nodes', failed: true }],
    ['the node of the label fails', { name: 'nodes', value: new Map(), failed: true, failedLabels: ['v1'] }],
  ])('saves the events and defers the claims when %s', async (_, nodes) => {
    const calls: string[] = [];
    const saved: L1EventStats[] = [];
    const l2 = { ...l2Checks(undefined), nodes } as L2Checks;

    await publishAndSaveEvents(
      { manifest: manifestOf([entry()]), events: events('finalized'), l2, store: recordingStore(calls, saved) },
      () => Promise.resolve(),
    );

    expect(saved[0]?.deferredClaims).toEqual([{ portal: PORTAL, id: '0xaa', attempts: 1 }]);
  });

  it('counts a deferred claim on the next run, also when the scan did not move the cursor', async () => {
    const stats = { ...events('none', []), deferredClaims: [{ portal: PORTAL, id: '0xbb' as Hex, attempts: 1 }] };

    const { calls, saved } = await publishAndSave(stats, checkedWithdrawals());

    expect(calls).toEqual(['publish 1', 'save']);
    expect(saved?.deferredClaims).toEqual([]);
  });

  it('drops a deferred claim after 12 failed checks', async () => {
    const stats = { ...events('none', []), deferredClaims: [{ portal: PORTAL, id: '0xbb' as Hex, attempts: 12 }] };

    const { saved } = await publishAndSave(stats, undefined);

    expect(saved?.deferredClaims).toEqual([]);
  });

  it('keeps at most the 8 newest deferred claims', async () => {
    const claims = Array.from({ length: 10 }, (_, index) => ({ portal: PORTAL, id: `0x0${index}` as Hex }));

    const { saved } = await publishAndSave(events('capped', claims), undefined);

    expect(saved?.deferredClaims.map(claim => claim.id)).toEqual(claims.slice(2).map(claim => claim.id));
  });

  it('does not save the events when the scan did not move the cursor and no claim is deferred', async () => {
    const { calls } = await publishAndSave(events('none'), checkedWithdrawals());

    expect(calls).toEqual(['publish 0']);
  });

  it('does not save the events when the publish fails', async () => {
    const calls: string[] = [];
    const store = recordingStore(calls, []);

    await expect(
      publishAndSaveEvents(
        { manifest: manifestOf([entry()]), events: events('finalized'), l2: l2Checks(checkedWithdrawals()), store },
        () => Promise.reject(new Error('flush failed')),
      ),
    ).rejects.toThrow('flush failed');
    expect(calls).toEqual([]);
  });
});

async function publishAndSave(
  stats: L1EventStats,
  withdrawals: Map<string, UnclaimedWithdrawals> | undefined,
): Promise<{ calls: string[]; saved?: L1EventStats }> {
  const calls: string[] = [];
  const saved: L1EventStats[] = [];
  await publishAndSaveEvents(
    { manifest: manifestOf([entry()]), events: stats, l2: l2Checks(withdrawals), store: recordingStore(calls, saved) },
    unmatched => {
      calls.push(`publish ${unmatched.get('v1')}`);
      return Promise.resolve();
    },
  );
  return { calls, saved: saved[0] };
}

function checkedWithdrawals(): Map<string, UnclaimedWithdrawals> {
  return new Map([['v1', { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals]]);
}

function recordingStore(calls: string[], saved: L1EventStats[]): EventStateStore {
  return {
    load: () => Promise.reject(new Error('not used')),
    save: state => {
      calls.push('save');
      saved.push(state);
      return Promise.resolve();
    },
  };
}

function events(
  scanned: EventScanEnd,
  claimedWithdrawals: ClaimedWithdrawal[] = [{ portal: PORTAL, id: '0xaa' as Hex }],
): L1EventStats {
  return { claimedWithdrawals, deferredClaims: [], scanned } as unknown as L1EventStats;
}

function l2Checks(withdrawals: Map<string, UnclaimedWithdrawals> | undefined): L2Checks {
  const nodes = new Map([['v1', {} as ObserverNode]]);
  return {
    nodes: { name: 'nodes', value: nodes, failed: false },
    withdrawals: { name: 'withdrawals', value: withdrawals, failed: withdrawals === undefined },
  } as L2Checks;
}
