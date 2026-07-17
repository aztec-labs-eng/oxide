// High-level reader for any Atlatl deposit subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { IDepositSubsidyManagerAbi } from './artifacts.js';

/// TS wrapper around IDepositSubsidyManager.sol
export class DepositSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly subsidyManager: GetContractReturnType<typeof IDepositSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.subsidyManager = getContract({ address, abi: IDepositSubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof IDepositSubsidyManagerAbi, ViemClient> {
    return this.subsidyManager;
  }

  async depositSubsidy(portal: EthAddress, token: EthAddress, fee: bigint): Promise<bigint> {
    return await this.subsidyManager.read.depositSubsidy([portal.toString(), token.toString(), fee]);
  }
}
