import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it } from '@jest/globals';

import { estimateDepositReward, evaluateProfit } from './profitability.js';

const TOKEN = EthAddress.random();
const PORTAL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();

function fakeClient(opts: { fee?: bigint; subsidy?: bigint }) {
  return {
    readContract: ({ functionName }: { functionName: string }) => {
      if (functionName === 'depositFee') {
        return Promise.resolve(opts.fee ?? 0n);
      }
      if (functionName === 'depositSubsidy') {
        return Promise.resolve(opts.subsidy ?? 0n);
      }
      throw new Error(`unexpected readContract ${functionName}`);
    },
  } as any;
}

describe('estimateDepositReward', () => {
  it('adds the sender-funded deposit fee and deposit subsidy', async () => {
    const result = await estimateDepositReward({
      publicClient: fakeClient({ fee: 3n, subsidy: 2n }),
      token: TOKEN,
      portal: PORTAL,
      depositFeeStore: FEE_STORE,
      subsidyManager: SUBSIDY_MANAGER,
    });

    expect(result).toEqual({ token: TOKEN, fee: 3n, subsidy: 2n, reward: 5n });
  });

  it('treats a missing subsidy manager as zero subsidy', async () => {
    const result = await estimateDepositReward({
      publicClient: fakeClient({ fee: 3n, subsidy: 2n }),
      token: TOKEN,
      portal: PORTAL,
      depositFeeStore: FEE_STORE,
      subsidyManager: EthAddress.ZERO,
    });

    expect(result).toEqual({ token: TOKEN, fee: 3n, subsidy: 0n, reward: 3n });
  });
});

describe('evaluateProfit', () => {
  const base = {
    gasCostValue: 1_000_000n,
    maxFeePerGas: 10n,
    allowUnprofitable: false,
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
    const result = evaluateProfit({ ...base, rewardValue: 0n, minProfit: 0n, allowUnprofitable: true });
    expect(result.ok).toBe(true);
  });

  it('defers when maxFeePerGas exceeds the cap', () => {
    const result = evaluateProfit({
      ...base,
      maxFeePerGas: 100n,
      rewardValue: 0n,
      minProfit: 0n,
      allowUnprofitable: true,
      maxFeePerGasCap: 50n,
    });
    expect(result).toMatchObject({ ok: false, reason: 'gas_too_high' });
  });
});
