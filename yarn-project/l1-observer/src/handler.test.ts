import { describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type L2Checks, publishAndSaveEvents } from './handler.js';
import type { EventScanEnd, EventStateStore, L1EventStats } from './l1_events.js';
import { PORTAL, entry, manifestOf } from './test_helpers.js';
import type { UnclaimedWithdrawals } from './withdrawals.js';

describe('publishAndSaveEvents', () => {
  it('saves the events after it publishes the metrics when every connected label has a result', async () => {
    const calls = await publishAndSave(events('finalized'), checkedWithdrawals());

    expect(calls).toEqual(['publish 0', 'save']);
  });

  it('holds back the save when the scan ends at the finalized block and the withdrawal check of a connected label fails', async () => {
    const calls = await publishAndSave(events('finalized'), undefined);

    expect(calls).toEqual(['publish undefined']);
  });

  it('saves the events when the scan stops at its per-run cap, also when the withdrawal check of a connected label fails', async () => {
    const calls = await publishAndSave(events('capped'), undefined);

    expect(calls).toEqual(['publish undefined', 'save']);
  });

  it('does not save the events when the scan did not move the cursor', async () => {
    const calls = await publishAndSave(events('none'), checkedWithdrawals());

    expect(calls).toEqual(['publish 0']);
  });

  it('does not save the events when the publish fails', async () => {
    const calls: string[] = [];
    const store = recordingStore(calls);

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
): Promise<string[]> {
  const calls: string[] = [];
  await publishAndSaveEvents(
    { manifest: manifestOf([entry()]), events: stats, l2: l2Checks(withdrawals), store: recordingStore(calls) },
    unmatched => {
      calls.push(`publish ${unmatched.get('v1')}`);
      return Promise.resolve();
    },
  );
  return calls;
}

function checkedWithdrawals(): Map<string, UnclaimedWithdrawals> {
  return new Map([['v1', { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals]]);
}

function recordingStore(calls: string[]): EventStateStore {
  return {
    load: () => Promise.reject(new Error('not used')),
    save: () => {
      calls.push('save');
      return Promise.resolve();
    },
  };
}

function events(scanned: EventScanEnd): L1EventStats {
  return { claimedWithdrawals: [{ portal: PORTAL, id: '0xaa' as Hex }], scanned } as L1EventStats;
}

function l2Checks(withdrawals: Map<string, UnclaimedWithdrawals> | undefined): L2Checks {
  const nodes = new Map([['v1', {} as ObserverNode]]);
  return {
    nodes: { name: 'nodes', value: nodes, failed: false },
    withdrawals: { name: 'withdrawals', value: withdrawals, failed: withdrawals === undefined },
  } as L2Checks;
}
