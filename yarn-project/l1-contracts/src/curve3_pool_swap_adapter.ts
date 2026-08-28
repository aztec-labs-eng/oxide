import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { Curve3PoolSwapAdapterAbi } from './artifacts.js';

/** Typed handle for one fixed Curve 3pool deposit route. */
export class Curve3PoolSwapAdapterContract {
  public readonly address: EthAddress;
  private readonly adapter: GetContractReturnType<typeof Curve3PoolSwapAdapterAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.adapter = getContract({ address, abi: Curve3PoolSwapAdapterAbi, client });
  }

  getContract(): GetContractReturnType<typeof Curve3PoolSwapAdapterAbi, ViemClient> {
    return this.adapter;
  }

  @memoize
  async inputToken(): Promise<EthAddress> {
    return EthAddress.fromString(await this.adapter.read.INPUT_TOKEN());
  }

  @memoize
  async outputToken(): Promise<EthAddress> {
    return EthAddress.fromString(await this.adapter.read.OUTPUT_TOKEN());
  }
}
