// High-level wrapper around the Atlatl `SubsidyManager` L1 contract.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { SubsidyManagerAbi } from './artifacts.js';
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
  private readonly subsidyManager: GetContractReturnType<typeof SubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.subsidyManager = getContract({ address, abi: SubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof SubsidyManagerAbi, ViemClient> {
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

  /** Subsidy the manager would add on top of `fee` for a deposit sweep right now (budget-gated). */
  async depositSubsidy(portal: EthAddress, token: EthAddress, fee: bigint): Promise<bigint> {
    return await this.subsidyManager.read.depositSubsidy([portal.toString(), token.toString(), fee]);
  }
}
