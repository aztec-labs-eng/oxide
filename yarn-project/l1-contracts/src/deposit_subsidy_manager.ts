// High-level reader for any deposit-flow subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { DepositSubsidyManagerAbi } from './artifacts.js';

/// TS Wrapper around DepositSubsidyManager.sol
export class DepositSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly manager: GetContractReturnType<typeof DepositSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.manager = getContract({ address, abi: DepositSubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof DepositSubsidyManagerAbi, ViemClient> {
    return this.manager;
  }

  /**
   * The subsidy this manager would grant a sweep that burnt `measuredGasUsed` of gas.
   *
   * What a sweep is actually paid comes from the gas it really burns, which only running it can tell you — simulate
   * `sweepForSubsidy` and read its return value for that. This is the same model reached with a gas figure of the
   * caller's choosing, for sizing and for monitoring.
   *
   * No portal argument: this manager serves the one portal it was constructed against.
   */
  async quoteSubsidy(fee: bigint, measuredGasUsed: bigint): Promise<bigint> {
    return await this.manager.read.quoteSubsidy([fee, measuredGasUsed]);
  }
}
