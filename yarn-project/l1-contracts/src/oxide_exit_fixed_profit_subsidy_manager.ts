// High-level reader for a deployed OxideExitFixedProfitSubsidyManager's configuration.
import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  type GetContractReturnType,
  type Hex,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  getContract,
  maxUint256,
  zeroAddress,
} from 'viem';

import { OxideExitFixedProfitSubsidyManagerAbi } from './artifacts.js';
import { type RewardContext, toRewardContextArgs } from './pool.js';

export interface SubsidyQuoteOptions {
  /** `tx.gasprice` for the eth_call, so the manager prices its gas reimbursement at the intended submission
   *  price. Omit to run at the node default. */
  gasPrice?: bigint;
}

export class OxideExitFixedProfitSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly manager: GetContractReturnType<typeof OxideExitFixedProfitSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.manager = getContract({ address, abi: OxideExitFixedProfitSubsidyManagerAbi, client });
  }

  @memoize
  async token(): Promise<EthAddress> {
    return EthAddress.fromString(await this.manager.read.TOKEN());
  }

  @memoize
  async portal(): Promise<EthAddress> {
    return EthAddress.fromString(await this.manager.read.PORTAL());
  }

  /** An account's balance of the portal token. A zero balance means the next transfer to it pays the
   *  zero→non-zero SSTORE premium — used to price the withdrawal-recipient cold-write premium. */
  async balanceOf(account: Hex): Promise<bigint> {
    const token = (await this.token()).toString();
    return this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
  }

  /** The manager's own balance of the portal token — its available budget to pay subsidy from. */
  getBalance(): Promise<bigint> {
    return this.balanceOf(this.address.toString());
  }

  batchWithdrawalSubsidy(
    portal: EthAddress,
    contexts: RewardContext[],
    allowingSkip: boolean,
    rewardRecipient: EthAddress,
    options?: SubsidyQuoteOptions,
  ): Promise<bigint> {
    return this.quoteSubsidy('batchWithdrawalSubsidy', portal, contexts, allowingSkip, rewardRecipient, options);
  }

  batchProverSubsidy(
    portal: EthAddress,
    contexts: RewardContext[],
    allowingSkip: boolean,
    rewardRecipient: EthAddress,
    options?: SubsidyQuoteOptions,
  ): Promise<bigint> {
    return this.quoteSubsidy('batchProverSubsidy', portal, contexts, allowingSkip, rewardRecipient, options);
  }

  private async quoteSubsidy(
    functionName: 'batchWithdrawalSubsidy' | 'batchProverSubsidy',
    portal: EthAddress,
    contexts: RewardContext[],
    allowingSkip: boolean,
    rewardRecipient: EthAddress,
    options?: SubsidyQuoteOptions,
  ): Promise<bigint> {
    const data = encodeFunctionData({
      abi: OxideExitFixedProfitSubsidyManagerAbi,
      functionName,
      args: [portal.toString(), contexts.map(toRewardContextArgs), allowingSkip, rewardRecipient.toString()],
    });
    // Quoting uses nonzero gasPrice, so we need funds to read. Mock the funds with a state override.
    const sender = this.client.account?.address ?? zeroAddress;
    const { data: result } = await this.client.call({
      account: sender,
      to: this.address.toString(),
      data,
      gasPrice: options?.gasPrice,
      stateOverride: options?.gasPrice ? [{ address: sender, balance: maxUint256 }] : undefined,
    });
    return decodeFunctionResult({ abi: OxideExitFixedProfitSubsidyManagerAbi, functionName, data: result! });
  }
}
