// High-level reader for any deposit-flow subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { DepositSubsidyManagerAbi, IDepositSubsidyManagerAbi } from './artifacts.js';

/// TS Wrapper around DepositSubsidyManager.sol
export class DepositSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly manager: GetContractReturnType<typeof IDepositSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.manager = getContract({ address, abi: IDepositSubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof IDepositSubsidyManagerAbi, ViemClient> {
    return this.manager;
  }

  async depositSubsidy(portal: EthAddress, token: EthAddress, fee: bigint): Promise<bigint> {
    return await this.manager.read.depositSubsidy([portal.toString(), token.toString(), fee]);
  }

  /** The ETH/USD AggregatorV3 feed of the concrete DepositSubsidyManager; reverts for implementations without one. */
  @memoize
  async priceFeed(): Promise<EthAddress> {
    return EthAddress.fromString(
      await this.client.readContract({
        address: this.address.toString(),
        abi: DepositSubsidyManagerAbi,
        functionName: 'PRICE_FEED',
      }),
    );
  }
}
