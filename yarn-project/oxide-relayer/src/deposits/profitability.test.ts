import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';

import { computeProfitAwareMaxFeePerGas, estimateDepositReward, evaluateProfit } from './profitability.js';

const TOKEN = EthAddress.random();
const PORTAL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();

function fakeClient(opts: { fee?: bigint; subsidy?: bigint } = {}) {
  return {
    readContract: jest.fn((args: { functionName: string }) => {
      if (args.functionName === 'depositFee') {
        return Promise.resolve(opts.fee ?? 0n);
      }
      if (args.functionName === 'depositSubsidy') {
        return Promise.resolve(opts.subsidy ?? 0n);
      }
      throw new Error(`unexpected readContract ${args.functionName}`);
    }),
  } as any;
}

describe('estimateDepositReward', () => {
  it('is the store fee alone when no subsidy manager is configured', async () => {
    const client = fakeClient({ fee: 100_000n });
    const reward = await estimateDepositReward({ publicClient: client, portal: PORTAL }, TOKEN, FEE_STORE);
    expect(reward).toBe(100_000n);
  });

  it('adds the granted subsidy to the store fee', async () => {
    const client = fakeClient({ fee: 100_000n, subsidy: 400_000n });
    const reward = await estimateDepositReward(
      { publicClient: client, portal: PORTAL, depositSubsidyManager: SUBSIDY_MANAGER },
      TOKEN,
      FEE_STORE,
    );
    expect(reward).toBe(500_000n);
  });
});

describe('evaluateProfit', () => {
  const base = {
    gasCostValue: 1_000_000n,
    maxFeePerGas: 10n,
    allowUnprofitable: false as const,
  };

  it('rejects a zero-reward sweep that cannot cover gas', () => {
    expect(evaluateProfit({ ...base, rewardValue: 0n, minProfit: 0n })).toEqual({
      ok: false,
      expectedProfit: -1_000_000n,
      reason: 'unprofitable',
    });
  });

  it('accepts a sweep meeting the profit floor', () => {
    const result = evaluateProfit({ ...base, rewardValue: 2_000_000n, minProfit: 500_000n });
    expect(result.ok).toBe(true);
    expect(result.expectedProfit).toBe(1_000_000n);
  });

  it('rejects a sweep just below the profit floor', () => {
    const result = evaluateProfit({ ...base, rewardValue: 1_000_000n, minProfit: 1n });
    expect(result).toEqual({ ok: false, expectedProfit: 0n, reason: 'unprofitable' });
  });

  it('accepts a sweep exactly at the profit floor', () => {
    // expectedProfit == minProfit must pass: the check is `< minProfit`, not `<=`.
    const result = evaluateProfit({ ...base, rewardValue: 1_000_000n, minProfit: 0n });
    expect(result).toEqual({ ok: true, expectedProfit: 0n });
  });

  it('submits anyway when allowUnprofitable is set', () => {
    const result = evaluateProfit({ maxFeePerGas: 10n, allowUnprofitable: true });
    expect(result).toEqual({ ok: true });
  });

  it('defers when maxFeePerGas exceeds the cap', () => {
    const result = evaluateProfit({
      maxFeePerGas: 100n,
      allowUnprofitable: true,
      maxFeePerGasCap: 50n,
    });
    expect(result).toMatchObject({ ok: false, reason: 'gas_too_high' });
  });
});

describe('computeProfitAwareMaxFeePerGas', () => {
  const base = {
    minProfit: 0n,
    gasLimit: 100_000n,
    nativeUnitPrice: 1n,
    networkMaxFeePerGas: 10n,
  };

  it('raises the cap up to what the reward can still afford above minProfit', () => {
    // (2_000_000 - 500_000) / 1 / 100_000 = 15, above the network's 10.
    const result = computeProfitAwareMaxFeePerGas({ ...base, rewardValue: 2_000_000n, minProfit: 500_000n });
    expect(result).toBe(15n);
  });

  it('never drops below the network estimate even when the reward affords less', () => {
    // (2_000_000 - 0) / 3 / 100_000 = 6, below the network's 10.
    const result = computeProfitAwareMaxFeePerGas({
      ...base,
      rewardValue: 2_000_000n,
      nativeUnitPrice: 3n,
    });
    expect(result).toBe(10n);
  });

  it('falls back to the network estimate when there is no profit budget at all', () => {
    const result = computeProfitAwareMaxFeePerGas({ ...base, rewardValue: 500_000n, minProfit: 500_000n });
    expect(result).toBe(10n);
  });

  it('respects an operator cap even when the reward could afford more', () => {
    const result = computeProfitAwareMaxFeePerGas({
      ...base,
      rewardValue: 2_000_000n,
      maxFeePerGasCap: 12n,
    });
    expect(result).toBe(12n);
  });

  it('falls back to the network estimate when the native unit price is unknown (zero)', () => {
    const result = computeProfitAwareMaxFeePerGas({ ...base, rewardValue: 2_000_000n, nativeUnitPrice: 0n });
    expect(result).toBe(10n);
  });
});
