import { describe, expect, it } from '@jest/globals';

import type { ObserverNode } from './aztec_node.js';
import { readL2Tips } from './l2_tips.js';

const NOW = 1_700_000_000;
const EPOCH_SECONDS = 32 * 72;

describe('readL2Tips', () => {
  it('reports the overdue part of the proven tip age beyond the proof submission window', async () => {
    const window = 2 * EPOCH_SECONDS;
    const onTime = fakeNode({ proven: [90, NOW - window + 60], finalized: [80, NOW - 3 * EPOCH_SECONDS] });
    const late = fakeNode({ proven: [70, NOW - window - 600], finalized: [60, NOW - 4 * EPOCH_SECONDS] });

    const { value, failures } = await readL2Tips(
      new Map([
        ['v1', onTime],
        ['v2', onTime],
        ['v3', late],
      ]),
      NOW,
    );

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual({
      provenBlock: 90,
      provenAgeSeconds: window - 60,
      provenOverdueSeconds: 0,
      finalizedAgeSeconds: 3 * EPOCH_SECONDS,
    });
    expect(value.get('v2')).toEqual(value.get('v1'));
    expect(value.get('v3')?.provenOverdueSeconds).toBe(600);
    expect(onTime.reads).toBe(1);
  });

  it('fails only the labels of a node that does not answer', async () => {
    const good = fakeNode({ proven: [90, NOW - 60], finalized: [80, NOW - 120] });
    const broken = { getL1Constants: () => Promise.reject(new Error('ECONNREFUSED')) } as unknown as ObserverNode;

    const { value, failures } = await readL2Tips(
      new Map([
        ['v1', good],
        ['v2', broken],
      ]),
      NOW,
    );

    expect([...value.keys()]).toEqual(['v1']);
    expect(failures.map(failure => failure.label)).toEqual(['v2']);
  });
});

function fakeNode(tips: { proven: [number, number]; finalized: [number, number] }) {
  const node = {
    reads: 0,
    getL1Constants: () => {
      node.reads += 1;
      return Promise.resolve({ slotDuration: 72, epochDuration: 32, proofSubmissionEpochs: 1 });
    },
    getBlockData: (tag: 'proven' | 'finalized') => {
      const [blockNumber, timestamp] = tips[tag];
      return Promise.resolve({ header: { globalVariables: { blockNumber, timestamp: BigInt(timestamp) } } });
    },
  };
  return node as typeof node & ObserverNode;
}
