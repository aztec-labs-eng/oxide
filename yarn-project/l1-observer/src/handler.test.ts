import { describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type L2Checks, publishAndSaveEvents } from './handler.js';
import type { EventStateStore, L1EventStats } from './l1_events.js';
import { PORTAL, entry, manifestOf } from './test_helpers.js';
import type { UnclaimedWithdrawals } from './withdrawals.js';

describe('publishAndSaveEvents', () => {
  it('saves the events after it publishes the metrics when every connected label has a result', async () => {
    const calls: string[] = [];
    const store = recordingStore(calls);
    const withdrawals = new Map([['v1', { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals]]);

    await publishAndSaveEvents(
      { manifest: manifestOf([entry()]), events: events(), l2: l2Checks(withdrawals), store },
      unmatched => {
        calls.push(`publish ${unmatched.get('v1')}`);
        return Promise.resolve();
      },
    );

    expect(calls).toEqual(['publish 0', 'save']);
  });

  it('publishes the metrics but does not save the events when the withdrawal check of a connected label fails', async () => {
    const calls: string[] = [];
    const store = recordingStore(calls);

    await publishAndSaveEvents(
      { manifest: manifestOf([entry()]), events: events(), l2: l2Checks(undefined), store },
      () => {
        calls.push('publish');
        return Promise.resolve();
      },
    );

    expect(calls).toEqual(['publish']);
  });

  it('does not save the events when the publish fails', async () => {
    const calls: string[] = [];
    const store = recordingStore(calls);
    const withdrawals = new Map([['v1', { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals]]);

    await expect(
      publishAndSaveEvents(
        { manifest: manifestOf([entry()]), events: events(), l2: l2Checks(withdrawals), store },
        () => Promise.reject(new Error('flush failed')),
      ),
    ).rejects.toThrow('flush failed');
    expect(calls).toEqual([]);
  });
});

function recordingStore(calls: string[]): EventStateStore {
  return {
    load: () => Promise.reject(new Error('not used')),
    save: () => {
      calls.push('save');
      return Promise.resolve();
    },
  };
}

function events(): L1EventStats {
  return { claimedWithdrawals: [{ portal: PORTAL, id: '0xaa' as Hex }] } as L1EventStats;
}

function l2Checks(withdrawals: Map<string, UnclaimedWithdrawals> | undefined): L2Checks {
  const nodes = new Map([['v1', {} as ObserverNode]]);
  return {
    nodes: { name: 'nodes', value: nodes, failed: false },
    withdrawals: { name: 'withdrawals', value: withdrawals, failed: withdrawals === undefined },
  } as L2Checks;
}
