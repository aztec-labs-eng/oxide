import { EthAddress } from '@aztec/aztec.js/addresses';

import { calldataTokens } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';

import { computeProfitAwareMaxFeePerGas, estimateDepositReward, evaluateProfit } from './profitability.js';

const PORTAL_TOKEN = EthAddress.random();
const FEE_STORE = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();

function fakeClient(opts: { fee?: bigint; refund?: bigint } = {}) {
  const reads: { functionName: string; args: unknown[] }[] = [];
  const client = {
    reads,
    readContract: jest.fn((call: { functionName: string; args: unknown[] }) => {
      reads.push(call);
      if (call.functionName === 'depositFee') {
        return Promise.resolve(opts.fee ?? 0n);
      }
      if (call.functionName === 'refundQuote') {
        return Promise.resolve(opts.refund ?? 0n);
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

describe('calldataTokens', () => {
  it('charges one token per zero byte and four per nonzero byte', () => {
    // 2 zero bytes + 3 nonzero bytes: 2 + 4*3 = 14.
    expect(calldataTokens('0x0000ffffff')).toBe(14n);
  });
});

describe('estimateDepositReward', () => {
  // 4-byte payload, all nonzero: 16 tokens; execution estimate backs out 21000 + 4*16 from the gas estimate.
  const SWEEP = { data: '0x12345678' as const, gasLimit: 121_064n };

  it('adds the quoted refund to the store fee', async () => {
    const client = fakeClient({ fee: 100_000n, refund: 400_000n });
    const reward = await estimateDepositReward(
      { publicClient: client, depositSubsidyManager: SUBSIDY_MANAGER, portalToken: PORTAL_TOKEN },
      FEE_STORE,
      SWEEP,
    );
    expect(reward).toBe(500_000n);
  });

  it('feeds the quote the calldata tokens and the execution leg of the gas estimate', async () => {
    const client = fakeClient({ fee: 100_000n, refund: 400_000n });
    await estimateDepositReward(
      { publicClient: client, depositSubsidyManager: SUBSIDY_MANAGER, portalToken: PORTAL_TOKEN },
      FEE_STORE,
      SWEEP,
    );

    expect(callArgs(client, 'depositFee')).toEqual([PORTAL_TOKEN.toString()]);
    // tokens = 16; exec = 121_064 - 21_000 - 4*16 = 100_000.
    expect(callArgs(client, 'refundQuote')).toEqual([16n, 100_000n, 100_000n]);
  });

  it('clamps the execution leg at zero when the estimate is below the metered legs', async () => {
    const client = fakeClient({ fee: 100_000n, refund: 0n });
    await estimateDepositReward(
      { publicClient: client, depositSubsidyManager: SUBSIDY_MANAGER, portalToken: PORTAL_TOKEN },
      FEE_STORE,
      { data: SWEEP.data, gasLimit: 1_000n },
    );

    expect(callArgs(client, 'refundQuote')).toEqual([16n, 0n, 100_000n]);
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
