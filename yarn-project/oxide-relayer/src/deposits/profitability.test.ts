import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it } from '@jest/globals';

import { estimateDepositReward, evaluateProfit } from './profitability.js';

describe('estimateDepositReward', () => {
  it('is zero while the deposit pool pays no tip', () => {
    const token = EthAddress.random();
    expect(estimateDepositReward(token)).toEqual({ token, reward: 0n });
  });
});

describe('evaluateProfit', () => {
  const base = { gasLimit: 100_000n, maxFeePerGas: 10n, allowUnprofitable: false };

  it('rejects a zero-reward sweep that cannot cover gas', () => {
    expect(evaluateProfit({ ...base, reward: 0n, minProfit: 0n })).toEqual({
      ok: false,
      expectedProfit: -1_000_000n,
      reason: 'unprofitable',
    });
  });

  it('accepts a sweep meeting the profit floor', () => {
    const result = evaluateProfit({ ...base, reward: 2_000_000n, minProfit: 500_000n });
    expect(result.ok).toBe(true);
    expect(result.expectedProfit).toBe(1_000_000n);
  });

  it('rejects a sweep just below the profit floor', () => {
    const result = evaluateProfit({ ...base, reward: 1_000_000n, minProfit: 1n });
    expect(result).toEqual({ ok: false, expectedProfit: 0n, reason: 'unprofitable' });
  });

  it('accepts a sweep exactly at the profit floor', () => {
    // expectedProfit == minProfit must pass: the check is `< minProfit`, not `<=`.
    const result = evaluateProfit({ ...base, reward: 1_000_000n, minProfit: 0n });
    expect(result).toEqual({ ok: true, expectedProfit: 0n });
  });

  it('submits anyway when allowUnprofitable is set', () => {
    const result = evaluateProfit({ ...base, reward: 0n, minProfit: 0n, allowUnprofitable: true });
    expect(result.ok).toBe(true);
  });

  it('defers when maxFeePerGas exceeds the cap', () => {
    const result = evaluateProfit({
      ...base,
      maxFeePerGas: 100n,
      reward: 0n,
      minProfit: 0n,
      allowUnprofitable: true,
      maxFeePerGasCap: 50n,
    });
    expect(result).toMatchObject({ ok: false, reason: 'gas_too_high' });
  });
});
