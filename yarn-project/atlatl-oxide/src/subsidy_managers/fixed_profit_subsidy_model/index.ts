import { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { OxideExitFixedProfitSubsidyManagerContract } from '@oxide/l1-contracts';
import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { BatchQuote, QuoteInputs, SubsidyModel } from '@atlatl/atlatl-js/subsidy_model.js';

export class FixedProfitSubsidyModel implements SubsidyModel {
  constructor(
    private readonly manager: OxideExitFixedProfitSubsidyManagerContract,
    private readonly forProver: boolean,
    private readonly portal: EthAddress,
    private readonly rewardRecipient: EthAddress,
  ) {}

  static async create(
    client: ViemClient,
    managerAddress: EthAddress,
    rail: 'processor' | 'prover',
    rewardRecipient: EthAddress,
  ): Promise<FixedProfitSubsidyModel> {
    const manager = new OxideExitFixedProfitSubsidyManagerContract(client, managerAddress);
    const portal = await manager.portal();
    return new FixedProfitSubsidyModel(manager, rail === 'prover', portal, rewardRecipient);
  }

  async quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): Promise<BatchQuote> {
    const { allowingSkip, gasPriceWei } = inputs;
    const options = { gasPrice: gasPriceWei };
    const subsidy = this.forProver
      ? await this.manager.batchProverSubsidy(this.portal, contexts, allowingSkip, this.rewardRecipient, options)
      : await this.manager.batchWithdrawalSubsidy(this.portal, contexts, allowingSkip, this.rewardRecipient, options);
    return { subsidy };
  }
}
