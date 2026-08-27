import { EthAddress } from '@aztec/aztec.js/addresses';

import { DEPOSIT_FEE } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';

import { computeProfitAwareMaxFeePerGas, estimateDepositReward, evaluateProfit } from './profitability.js';

const PORTAL_TOKEN = EthAddress.random();
const SENT_TOKEN = EthAddress.random();
const DEPOSIT_ROUTER = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();

const TOKENS = { sentToken: SENT_TOKEN, portalToken: PORTAL_TOKEN };

function fakeClient(opts: { fee?: bigint; subsidy?: bigint } = {}) {
  const reads: { address: string; functionName: string; args?: unknown[] }[] = [];
  const client = {
    reads,
    readContract: jest.fn((call: { address: string; functionName: string; args?: unknown[] }) => {
      reads.push(call);
      if (call.functionName === 'DEPOSIT_FEE') {
        return Promise.resolve(opts.fee ?? DEPOSIT_FEE);
      }
      if (call.functionName === 'depositSubsidy') {
        return Promise.resolve(opts.subsidy ?? 0n);
      }
      throw new Error(`unexpected readContract ${call.functionName}`);
    }),
  };
  return client as any;
}

/** Arguments the client was called with for `functionName`. */
function callArgs(client: any, functionName: string): unknown[] {
  const read = (client.reads as { functionName: string; args: unknown[] }[]).find(r => r.functionName === functionName);
  expect(read).toBeDefined();
  return read!.args;
}

describe('estimateDepositReward', () => {
  it('adds the granted subsidy to the protocol fee', async () => {
    const fee = 123_456n;
    const client = fakeClient({ fee, subsidy: 400_000n });
    const reward = await estimateDepositReward(
      {
        publicClient: client,
        depositRouter: DEPOSIT_ROUTER,
        depositSubsidyManager: SUBSIDY_MANAGER,
      },
      TOKENS,
    );
    expect(reward).toBe(fee + 400_000n);
    expect(client.reads.find((call: { functionName: string }) => call.functionName === 'DEPOSIT_FEE')?.address).toBe(
      DEPOSIT_ROUTER.toString(),
    );
  });

  it('quotes the subsidy on the sent token with the protocol fee', async () => {
    const client = fakeClient({ subsidy: 400_000n });
    await estimateDepositReward(
      {
        publicClient: client,
        depositRouter: DEPOSIT_ROUTER,
        depositSubsidyManager: SUBSIDY_MANAGER,
      },
      TOKENS,
    );

    expect(callArgs(client, 'depositSubsidy')).toEqual([SENT_TOKEN.toString()]);
  });

  it('uses only the fee when the subsidy manager is zero', async () => {
    const client = fakeClient({ fee: 123n, subsidy: 400_000n });
    const reward = await estimateDepositReward(
      {
        publicClient: client,
        depositRouter: DEPOSIT_ROUTER,
        depositSubsidyManager: EthAddress.ZERO,
      },
      TOKENS,
    );

    expect(reward).toBe(123n);
    expect(client.reads.some((call: { functionName: string }) => call.functionName === 'depositSubsidy')).toBe(false);
  });
});

describe('evaluateProfit', () => {
  const base = {
    gasCostValue: 1_000_000n,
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
});

describe('computeProfitAwareMaxFeePerGas', () => {
  const base = {
    minProfit: 0n,
    gasLimit: 100_000n,
    usdPerWei: 1n,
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
      usdPerWei: 3n,
    });
    expect(result).toBe(10n);
  });

  it('falls back to the network estimate when there is no profit budget at all', () => {
    const result = computeProfitAwareMaxFeePerGas({ ...base, rewardValue: 500_000n, minProfit: 500_000n });
    expect(result).toBe(10n);
  });

  it('falls back to the network estimate when the native unit price is unknown (zero)', () => {
    const result = computeProfitAwareMaxFeePerGas({ ...base, rewardValue: 2_000_000n, usdPerWei: 0n });
    expect(result).toBe(10n);
  });
});
