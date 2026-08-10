import { EthAddress } from '@aztec/foundation/eth-address';

import type { WithdrawalSubsidyManagerContract } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';

import { WithdrawalSubsidyModel } from './index.js';

// The gas-price ceiling stays in the pricing struct because the manager keeps it as its own backstop, but the
// model no longer reads it.
function fakeManager(maxPriorityFeeWei: bigint, gasPriceCeilingWei = 0n) {
  return {
    getPricing: jest.fn(() => Promise.resolve({ gasPriceCeilingWei, maxPriorityFeeWei, tokenWeiPerEth: 0n })),
  } as unknown as WithdrawalSubsidyManagerContract;
}

describe('WithdrawalSubsidyModel pricing bounds', () => {
  it("surfaces the manager's priority-fee reimbursement cap", async () => {
    const model = new WithdrawalSubsidyModel(
      fakeManager(2_000_000_000n),
      false,
      EthAddress.random(),
      EthAddress.random(),
    );

    await expect(model.getMaxPriorityFeeWei()).resolves.toBe(2_000_000_000n);
  });
});
