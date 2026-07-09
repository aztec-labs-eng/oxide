// High-level reader for a deployed OxideExitFixedProfitSubsidyManager's configuration.
import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, erc20Abi, getContract } from 'viem';

import { OxideExitFixedProfitSubsidyManagerAbi } from './artifacts.js';

export interface FixedProfitOperationConfig {
  fixedProfitToken: bigint;
  maxSubsidyToken: bigint;
}

export interface FixedProfitPricing {
  gasPriceCeilingWei: bigint;
  maxPriorityFeeWei: bigint;
  tokenWeiPerEth: bigint;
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

  async getProcessorConfig(selector: Hex): Promise<FixedProfitOperationConfig> {
    return toOperationConfig(await this.manager.read.$processorConfig([selector]));
  }

  async getProverConfig(selector: Hex): Promise<FixedProfitOperationConfig> {
    return toOperationConfig(await this.manager.read.$proverConfig([selector]));
  }

  async getPricing(): Promise<FixedProfitPricing> {
    const { gasPriceCeilingWei, maxPriorityFeeWei, tokenWeiPerEth } = await this.manager.read.getPricing();
    return { gasPriceCeilingWei, maxPriorityFeeWei, tokenWeiPerEth };
  }
}

function toOperationConfig([fixedProfitToken, maxSubsidyToken]: readonly [bigint, bigint]): FixedProfitOperationConfig {
  return { fixedProfitToken, maxSubsidyToken };
}
