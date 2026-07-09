// High-level reader for any Atlatl subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { ISubsidyManagerAbi } from './artifacts.js';
import { type RewardContext, toRewardContextArgs } from './pool.js';

export { RewardContext };

/// TS Wrapper around SubsidyManager.sol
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

  async withdrawalSubsidy(portal: EthAddress, context: RewardContext, totalProcessorSubsidy: bigint): Promise<bigint> {
    return await this.subsidyManager.read.withdrawalSubsidy([
      portal.toString(),
      toRewardContextArgs(context),
      totalProcessorSubsidy,
    ]);
  }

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

  async depositSubsidy(portal: EthAddress, token: EthAddress, fee: bigint): Promise<bigint> {
    return await this.subsidyManager.read.depositSubsidy([portal.toString(), token.toString(), fee]);
  }
}
