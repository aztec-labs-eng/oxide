// High-level reader for a deployed WithdrawalSubsidyManager's configuration.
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

import { WithdrawalSubsidyManagerAbi } from './artifacts.js';
import { type RewardContext, toRewardContextArgs } from './pool.js';

export interface SubsidyQuoteOptions {
  /** `tx.gasprice` for the eth_call, so the manager prices its gas reimbursement at the intended submission
   *  price. Omit to run at the node default. */
  gasPrice?: bigint;
}

/** gas-pricing knobs read from `WithdrawalSubsidyManager.getPricing()`. */
interface WithdrawalSubsidyPricing {
  gasPriceCeilingWei: bigint;
  maxPriorityFeeWei: bigint;
  tokenWeiPerEth: bigint;
}

export class WithdrawalSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly manager: GetContractReturnType<typeof WithdrawalSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.manager = getContract({ address, abi: WithdrawalSubsidyManagerAbi, client });
  }

  @memoize
  async token(): Promise<EthAddress> {
    return EthAddress.fromString(await this.manager.read.TOKEN());
  }

  @memoize
  async portal(): Promise<EthAddress> {
    return EthAddress.fromString(await this.manager.read.PORTAL());
  }

  /** The ETH/USD AggregatorV3 feed the manager prices gas with. */
  @memoize
  async priceFeed(): Promise<EthAddress> {
    return EthAddress.fromString(await this.manager.read.PRICE_FEED());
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

  /** Not memoized: governance can update these via `setPricing`. */
  async getPricing(): Promise<WithdrawalSubsidyPricing> {
    const pricing = await this.manager.read.getPricing();
    return {
      gasPriceCeilingWei: pricing.gasPriceCeilingWei,
      maxPriorityFeeWei: pricing.maxPriorityFeeWei,
      tokenWeiPerEth: pricing.tokenWeiPerEth,
    };
  }

  batchWithdrawalSubsidy(
    portal: EthAddress,
    contexts: RewardContext[],
    rewardRecipient: EthAddress,
    options?: SubsidyQuoteOptions,
  ): Promise<bigint> {
    const data = encodeFunctionData({
      abi: WithdrawalSubsidyManagerAbi,
      functionName: 'batchWithdrawalSubsidy',
      args: [portal.toString(), contexts.map(toRewardContextArgs), rewardRecipient.toString()],
    });
    return this.quoteSubsidy('batchWithdrawalSubsidy', data, options);
  }

  batchProverSubsidy(
    portal: EthAddress,
    contexts: RewardContext[],
    rewardRecipient: EthAddress,
    options?: SubsidyQuoteOptions,
  ): Promise<bigint> {
    const data = encodeFunctionData({
      abi: WithdrawalSubsidyManagerAbi,
      functionName: 'batchProverSubsidy',
      args: [portal.toString(), contexts.map(toRewardContextArgs), rewardRecipient.toString()],
    });
    return this.quoteSubsidy('batchProverSubsidy', data, options);
  }

  private async quoteSubsidy(
    functionName: 'batchWithdrawalSubsidy' | 'batchProverSubsidy',
    data: Hex,
    options?: SubsidyQuoteOptions,
  ): Promise<bigint> {
    // Quoting uses nonzero gasPrice, so we need funds to read. Mock the funds with a state override.
    const sender = this.client.account?.address ?? zeroAddress;
    const { data: result } = await this.client.call({
      account: sender,
      to: this.address.toString(),
      data,
      gasPrice: options?.gasPrice,
      stateOverride: options?.gasPrice ? [{ address: sender, balance: maxUint256 }] : undefined,
    });
    return decodeFunctionResult({ abi: WithdrawalSubsidyManagerAbi, functionName, data: result! });
  }
}
