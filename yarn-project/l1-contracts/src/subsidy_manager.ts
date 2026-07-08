// High-level reader for any Atlatl subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { ISubsidyManagerAbi } from './artifacts.js';
import { type RewardContext, toRewardContextArgs } from './pool.js';

export { RewardContext };

/**
 * Reads a SubsidyManager — the subsidy budget the Pool consults while processing a batch.
 *
 * The `*Subsidy` queries are the same ones the Pool makes per message, exposed here for off-chain
 * profitability estimation by processors and provers.
 *
 * Settlement (`release`) is driven by the Pool contract on-chain, not by off-chain callers, so it is
 * not surfaced here.
 */
export class SubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly subsidyManager: GetContractReturnType<typeof ISubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.subsidyManager = getContract({ address, abi: ISubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof ISubsidyManagerAbi, ViemClient> {
    return this.subsidyManager;
  }

  /** Extra processor subsidy that would top up `context`'s processor reward, given the subsidy
   *  already accrued in the current batch. The Pool's taper/cutoff policy reads the running total. */
  async withdrawalSubsidy(portal: EthAddress, context: RewardContext, totalProcessorSubsidy: bigint): Promise<bigint> {
    return await this.subsidyManager.read.withdrawalSubsidy([
      portal.toString(),
      toRewardContextArgs(context),
      totalProcessorSubsidy,
    ]);
  }

  /** Extra prover subsidy that would top up `context`'s prover-reward bucket, given the subsidy
   *  already accrued in the current batch. */
  async proverSubsidy(portal: EthAddress, context: RewardContext, totalProverSubsidy: bigint): Promise<bigint> {
    return await this.subsidyManager.read.proverSubsidy([
      portal.toString(),
      toRewardContextArgs(context),
      totalProverSubsidy,
    ]);
  }

  async batchWithdrawalSubsidy(
    portal: EthAddress,
    contexts: RewardContext[],
    allowingSkip: boolean,
    rewardRecipient: EthAddress,
  ): Promise<bigint> {
    return await this.subsidyManager.read.batchWithdrawalSubsidy([
      portal.toString(),
      contexts.map(toRewardContextArgs),
      allowingSkip,
      rewardRecipient.toString(),
    ]);
  }

  async batchProverSubsidy(
    portal: EthAddress,
    contexts: RewardContext[],
    allowingSkip: boolean,
    rewardRecipient: EthAddress,
  ): Promise<bigint> {
    return await this.subsidyManager.read.batchProverSubsidy([
      portal.toString(),
      contexts.map(toRewardContextArgs),
      allowingSkip,
      rewardRecipient.toString(),
    ]);
  }
}
