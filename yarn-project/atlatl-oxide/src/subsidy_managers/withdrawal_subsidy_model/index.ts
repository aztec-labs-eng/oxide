import { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { WithdrawalSubsidyManagerContract } from '@oxide/l1-contracts';
import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { BatchQuote, QuoteInputs, SubsidyModel } from '@atlatl/atlatl-js/subsidy_model.js';

export class WithdrawalSubsidyModel implements SubsidyModel {
  constructor(
    private readonly manager: WithdrawalSubsidyManagerContract,
    private readonly forProver: boolean,
    private readonly portal: EthAddress,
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
