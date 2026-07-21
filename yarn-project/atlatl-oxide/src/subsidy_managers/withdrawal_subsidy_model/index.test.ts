import { EthAddress } from '@aztec/foundation/eth-address';

import type { WithdrawalSubsidyManagerContract } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';

import { WithdrawalSubsidyModel } from './index.js';

function fakeManager(gasPriceCeilingWei: bigint, maxPriorityFeeWei = 0n) {
  return {
    getPricing: jest.fn(() => Promise.resolve({ gasPriceCeilingWei, maxPriorityFeeWei, tokenWeiPerEth: 0n })),
  } as unknown as WithdrawalSubsidyManagerContract;
}

describe('WithdrawalSubsidyModel pricing bounds', () => {
  it("surfaces the manager's gas-price ceiling", async () => {
    const model = new WithdrawalSubsidyModel(
      fakeManager(50_000_000_000n),
      false,
      EthAddress.random(),
      EthAddress.random(),
    );

    await expect(model.getMaxGasPriceWei()).resolves.toBe(50_000_000_000n);
  });

  it("surfaces the manager's priority-fee reimbursement cap", async () => {
    const model = new WithdrawalSubsidyModel(
      fakeManager(50_000_000_000n, 2_000_000_000n),
      false,
      EthAddress.random(),
      EthAddress.random(),
    );

    await expect(model.getMaxPriorityFeeWei()).resolves.toBe(2_000_000_000n);
  });
});
