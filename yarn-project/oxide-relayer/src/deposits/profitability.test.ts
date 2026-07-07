import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';

import { estimateDepositReward, evaluateProfit } from './profitability.js';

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
    expect(reward).toEqual({ token: TOKEN, fee: 100_000n, subsidy: 0n, reward: 100_000n });
  });

  it('adds the granted subsidy to the store fee', async () => {
    const client = fakeClient({ fee: 100_000n, subsidy: 400_000n });
    const reward = await estimateDepositReward(
      { publicClient: client, portal: PORTAL, subsidyManager: SUBSIDY_MANAGER },
      TOKEN,
      FEE_STORE,
    );
    expect(reward).toEqual({ token: TOKEN, fee: 100_000n, subsidy: 400_000n, reward: 500_000n });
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
