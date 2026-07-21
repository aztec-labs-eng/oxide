import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it, jest } from '@jest/globals';

import { WithdrawalSubsidyManagerContract } from './withdrawal_subsidy_manager.js';

function fakeClient(pricing: { gasPriceCeilingWei: bigint; maxPriorityFeeWei: bigint; tokenWeiPerEth: bigint }) {
  return {
    readContract: jest.fn(({ functionName }: { functionName: string }) => {
      if (functionName === 'getPricing') {
        return Promise.resolve(pricing);
      }
      throw new Error(`unexpected readContract ${functionName}`);
    }),
  } as any;
}

describe('WithdrawalSubsidyManagerContract.getPricing', () => {
  it('surfaces the governance-configured gas-pricing knobs', async () => {
    const pricing = { gasPriceCeilingWei: 50_000_000_000n, maxPriorityFeeWei: 2_000_000_000n, tokenWeiPerEth: 3_000n };
    const client = fakeClient(pricing);
    const manager = new WithdrawalSubsidyManagerContract(client, EthAddress.random());

    await expect(manager.getPricing()).resolves.toEqual(pricing);
  });
});
