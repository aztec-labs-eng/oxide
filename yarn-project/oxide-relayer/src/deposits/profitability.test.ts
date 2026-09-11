import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';
import { type Hex, encodeAbiParameters, encodeFunctionResult, multicall3Abi } from 'viem';

import {
  computeProfitAwareMaxFeePerGas,
  decodeSweepSubsidy,
  estimateDepositReward,
  evaluateProfit,
} from './profitability.js';
import type { SweepCall } from './sweep_calldata.js';

const SENDER = EthAddress.random();
const SIPA = EthAddress.random();
const IMPLEMENTATION = EthAddress.random();

const DIRECT_SWEEP: SweepCall = { to: SIPA.toString(), data: '0xdeadbeef', batched: false };
const GAS_PRICE = 3_000_000_000n;

function subsidyWord(subsidy: bigint): Hex {
  return encodeAbiParameters([{ type: 'uint256' }], [subsidy]);
}

function batchedResult(results: { success: boolean; returnData: Hex }[]): Hex {
  return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
}

function fakeClient(opts: { fee?: bigint; simulated?: Hex } = {}) {
  const calls: { to: string; account: string; gasPrice: bigint }[] = [];
  const feeReads: string[] = [];
  return {
    calls,
    feeReads,
    readContract: jest.fn((call: { functionName: string; args: unknown[]; address: string }) => {
      if (call.functionName === 'depositFee') {
        feeReads.push(call.address);
        return Promise.resolve(opts.fee ?? 0n);
      }
      throw new Error(`unexpected readContract ${call.functionName}`);
    }),
    call: jest.fn((req: { to: string; account: string; gasPrice: bigint }) => {
      calls.push(req);
      return Promise.resolve({ data: opts.simulated ?? subsidyWord(0n) });
    }),
  } as any;
}

describe('estimateDepositReward', () => {
  it('adds the subsidy the simulated sweep draws to the store fee', async () => {
    const client = fakeClient({ fee: 100_000n, simulated: subsidyWord(400_000n) });

    const reward = await estimateDepositReward(
      { publicClient: client },
      {
        sipa: SIPA,
        implementation: IMPLEMENTATION,
        sweep: DIRECT_SWEEP,
        sender: SENDER,
        gasPriceWei: GAS_PRICE,
      },
    );

    expect(reward).toBe(500_000n);
  });

  // The subsidy is priced on the gas the sweep burns and paid at the transaction's price less a floor, so the
  // simulation has to be the call that will be sent, run as the account that will send it, at the price it pays.
  it('simulates the exact sweep call as the sender, at the price it will pay', async () => {
    const client = fakeClient({ fee: 100_000n, simulated: subsidyWord(1n) });

    await estimateDepositReward(
      { publicClient: client },
      {
        sipa: SIPA,
        implementation: IMPLEMENTATION,
        sweep: DIRECT_SWEEP,
        sender: SENDER,
        gasPriceWei: GAS_PRICE,
      },
    );

    expect(client.calls).toEqual([
      expect.objectContaining({ to: SIPA.toString(), account: SENDER.toString(), gasPrice: GAS_PRICE }),
    ]);
  });

  it("quotes the fee off the SIPA's own implementation", async () => {
    const client = fakeClient({ fee: 100_000n });

    await estimateDepositReward(
      { publicClient: client },
      {
        sipa: SIPA,
        implementation: IMPLEMENTATION,
        sweep: DIRECT_SWEEP,
        sender: SENDER,
        gasPriceWei: GAS_PRICE,
      },
    );

    expect(client.readContract.mock.calls[0][0].address).toEqual(IMPLEMENTATION.toString());
  });
});

describe('decodeSweepSubsidy', () => {
  it('reads the word a direct sweep returns', () => {
    expect(decodeSweepSubsidy(subsidyWord(7n), false)).toBe(7n);
  });

  it('reads the sweep leg out of a deploy+sweep batch', () => {
    const data = batchedResult([
      { success: true, returnData: '0x' },
      { success: true, returnData: subsidyWord(9n) },
    ]);
    expect(decodeSweepSubsidy(data, true)).toBe(9n);
  });

  it('rejects a batch whose sweep leg did not succeed', () => {
    const data = batchedResult([
      { success: true, returnData: '0x' },
      { success: false, returnData: '0x' },
    ]);
    expect(() => decodeSweepSubsidy(data, true)).toThrow('sweep leg');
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
