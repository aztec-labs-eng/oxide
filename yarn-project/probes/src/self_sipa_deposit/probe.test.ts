import { describe, expect, it } from '@jest/globals';

import type { StepFn } from '../runner.js';
import { pollUntil, selfSipaDepositProbe, sipaFundingAmount } from './probe.js';

function recordingStep(steps: string[]): StepFn {
  return async (name, fn) => {
    const value = await fn();
    steps.push(name);
    return value;
  };
}

describe('selfSipaDepositProbe', () => {
  it('funds, broadcasts, waits for the tx and then for the sweep', async () => {
    const steps: string[] = [];
    const calls: string[] = [];
    const probe = selfSipaDepositProbe(() =>
      Promise.resolve({
        fund: () => Promise.resolve(7n),
        broadcast: () => Promise.resolve('tx'),
        mined: tx => Promise.resolve(void calls.push(`mined ${tx}`)),
        swept: from => Promise.resolve(void calls.push(`swept ${from}`)),
      }),
    );
    await probe.run(recordingStep(steps));
    expect(steps).toEqual(['setup', 'fund', 'broadcast', 'broadcast_mined', 'swept']);
    expect(calls).toEqual(['mined tx', 'swept 7']);
  });

  it('does not broadcast when the funding fails', async () => {
    let broadcast = false;
    const probe = selfSipaDepositProbe(() =>
      Promise.resolve({
        fund: () => Promise.reject(new Error('reverted')),
        broadcast: () => Promise.resolve(void (broadcast = true)),
        mined: () => Promise.resolve(),
        swept: () => Promise.resolve(),
      }),
    );
    await expect(probe.run(recordingStep([]))).rejects.toThrow('reverted');
    expect(broadcast).toBe(false);
  });
});

describe('pollUntil', () => {
  it('returns when the check passes', async () => {
    let calls = 0;
    await pollUntil(() => Promise.resolve(++calls === 3), { timeoutMs: 1000, intervalMs: 1, message: 'late' });
    expect(calls).toBe(3);
  });

  it('rejects after the timeout', async () => {
    let time = 0;
    const now = () => (time += 10);
    await expect(
      pollUntil(() => Promise.resolve(false), { timeoutMs: 25, intervalMs: 1, message: 'late', now }),
    ).rejects.toThrow('late');
  });
});

describe('sipaFundingAmount', () => {
  it('adds the sweep tip and the beneficiary fee to the bridged amount', () => {
    expect(sipaFundingAmount({ sweepTip: 100n, beneficiaryFee: 20n }, 1n)).toBe(121n);
  });

  it('rejects a bridged amount of zero', () => {
    expect(() => sipaFundingAmount({ sweepTip: 100n, beneficiaryFee: 0n }, 0n)).toThrow('must be positive');
  });
});
