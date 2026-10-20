import { describe, expect, it } from '@jest/globals';

import type { ObserverNode } from './aztec_node.js';
import { readL2Fees } from './l2_fees.js';

const CAP = 10_000_000_000_000n;
const CLAIM_FPC = { maxFeePerGas: CAP, feePadding: 1 };

describe('readL2Fees', () => {
  it('reports the highest current or predicted fee per mana and the headroom under the cap', async () => {
    const node = fakeNode({ current: 2_000_000_000n, predicted: [3_000_000_000n, 5_000_000_000n, 4_000_000_000n] });

    const { value, failures } = await readL2Fees({
      nodes: new Map([
        ['v1', node],
        ['v2', node],
      ]),
      claimFpc: CLAIM_FPC,
    });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual({ minFeePerMana: 5_000_000_000n, claimFpcFeeHeadroom: 2_000 });
    expect(value.get('v2')).toEqual(value.get('v1'));
    expect(node.reads).toBe(1);
  });

  it('uses the current fee when the node predicts no fees', async () => {
    const { value } = await readL2Fees({
      nodes: new Map([['v1', fakeNode({ current: 8_000_000_000_000n, predicted: [] })]]),
      claimFpc: CLAIM_FPC,
    });

    expect(value.get('v1')).toEqual({ minFeePerMana: 8_000_000_000_000n, claimFpcFeeHeadroom: 1.25 });
  });

  it('divides the cap by the padded fee', async () => {
    const { value } = await readL2Fees({
      nodes: new Map([['v1', fakeNode({ current: 4_000_000_000_000n, predicted: [] })]]),
      claimFpc: { maxFeePerGas: CAP, feePadding: 1.5 },
    });

    expect(value.get('v1')?.claimFpcFeeHeadroom).toBeCloseTo(10 / 6);
  });

  it('reports the lower of the L2 and DA headroom and ignores a zero fee', async () => {
    const { value } = await readL2Fees({
      nodes: new Map([
        ['v1', fakeNode({ current: 2_000_000_000_000n, predicted: [], currentDa: 4_000_000_000_000n })],
        [
          'v2',
          fakeNode({ current: 4_000_000_000_000n, predicted: [1_000_000_000_000n], predictedDa: [5_000_000_000_000n] }),
        ],
        ['v3', fakeNode({ current: 0n, predicted: [], currentDa: 8_000_000_000_000n })],
      ]),
      claimFpc: CLAIM_FPC,
    });

    expect(value.get('v1')).toEqual({ minFeePerMana: 2_000_000_000_000n, claimFpcFeeHeadroom: 2.5 });
    expect(value.get('v2')).toEqual({ minFeePerMana: 4_000_000_000_000n, claimFpcFeeHeadroom: 2 });
    expect(value.get('v3')).toEqual({ minFeePerMana: 0n, claimFpcFeeHeadroom: 1.25 });
  });

  it('omits the headroom when no cap is configured or the fee is zero', async () => {
    const { value } = await readL2Fees({
      nodes: new Map([
        ['v1', fakeNode({ current: 1n, predicted: [] })],
        ['v2', fakeNode({ current: 0n, predicted: [] })],
      ]),
    });
    const capped = await readL2Fees({
      nodes: new Map([['v2', fakeNode({ current: 0n, predicted: [0n] })]]),
      claimFpc: CLAIM_FPC,
    });

    expect(value.get('v1')).toEqual({ minFeePerMana: 1n });
    expect(value.get('v2')).toEqual({ minFeePerMana: 0n });
    expect(capped.value.get('v2')).toEqual({ minFeePerMana: 0n });
  });

  it('reports a failure for every label of a node that does not answer', async () => {
    const node = fakeNode({ current: 1n, predicted: [], error: new Error('node is down') });

    const { value, failures } = await readL2Fees({
      nodes: new Map([
        ['v1', node],
        ['v2', node],
      ]),
      claimFpc: CLAIM_FPC,
    });

    expect(value.size).toBe(0);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([
      ['v1', 'node is down'],
      ['v2', 'node is down'],
    ]);
  });
});

function fakeNode(fees: {
  current: bigint;
  predicted: bigint[];
  currentDa?: bigint;
  predictedDa?: bigint[];
  error?: Error;
}) {
  const node = {
    reads: 0,
    getCurrentMinFees: () => {
      node.reads += 1;
      return fees.error ? Promise.reject(fees.error) : Promise.resolve(gasFees(fees.current, fees.currentDa));
    },
    getPredictedMinFees: () =>
      Promise.resolve(fees.predicted.map((fee, index) => gasFees(fee, fees.predictedDa?.[index]))),
  };
  return node as typeof node & ObserverNode;
}

function gasFees(feePerL2Gas: bigint, feePerDaGas = 0n) {
  return { feePerDaGas, feePerL2Gas };
}
