import { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { WithdrawalSubsidyManagerContract } from '@oxide/l1-contracts';
import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { BatchQuote, QuoteInputs, SubsidyModel } from '@atlatl/atlatl-js/subsidy_model.js';

export class WithdrawalSubsidyModel implements SubsidyModel {
  constructor(
    private readonly manager: WithdrawalSubsidyManagerContract,
    private readonly forProver: boolean,
    readonly portal: EthAddress,
    private readonly rewardRecipient: EthAddress,
  ) {}

  static async create(
    client: ViemClient,
    managerAddress: EthAddress,
    rail: 'processor' | 'prover',
    rewardRecipient: EthAddress,
  ): Promise<WithdrawalSubsidyModel> {
    const manager = new WithdrawalSubsidyManagerContract(client, managerAddress);
    const portal = await manager.portal();
    return new WithdrawalSubsidyModel(manager, rail === 'prover', portal, rewardRecipient);
  }

  async quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): Promise<BatchQuote> {
    const { allowingSkip, gasPriceWei } = inputs;
    const options = { gasPrice: gasPriceWei };
    const subsidy = this.forProver
      ? await this.manager.batchProverSubsidy(this.portal, contexts, this.rewardRecipient, options)
      : await this.manager.batchWithdrawalSubsidy(
          this.portal,
          contexts,
          allowingSkip ?? false,
          this.rewardRecipient,
          options,
        );
    return { subsidy };
  }

  async getMaxGasPriceWei(): Promise<bigint> {
    return (await this.manager.getPricing()).gasPriceCeilingWei;
  }

  async getMaxPriorityFeeWei(): Promise<bigint> {
    return (await this.manager.getPricing()).maxPriorityFeeWei;
  }
}

/**
 * One model per portal, from the manager at the same index. Throws if the deployed manager is not pinned to the
 * corresponding portal.
 */
export async function createAlignedWithdrawalSubsidyModels(
  client: ViemClient,
  portalAddresses: EthAddress[],
  subsidyManagerAddresses: EthAddress[],
  rail: 'processor' | 'prover',
  rewardRecipient: EthAddress,
): Promise<WithdrawalSubsidyModel[]> {
  if (subsidyManagerAddresses.length !== portalAddresses.length) {
    throw new Error(
      `Expected one subsidy manager per portal: got ${subsidyManagerAddresses.length} managers for ` +
        `${portalAddresses.length} portals`,
    );
  }
  return await Promise.all(
    portalAddresses.map(async (portal, i) => {
      const model = await WithdrawalSubsidyModel.create(client, subsidyManagerAddresses[i], rail, rewardRecipient);
      if (!model.portal.equals(portal)) {
        throw new Error(
          `Subsidy manager ${subsidyManagerAddresses[i]} is pinned to portal ${model.portal}, not ${portal}`,
        );
      }
      return model;
    }),
  );
}
