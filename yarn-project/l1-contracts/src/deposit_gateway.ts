import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { getContract } from 'viem';
import type { GetContractReturnType, Hex } from 'viem';

import { DepositGatewayAbi } from './artifacts.js';

export class DepositGatewayContract {
  public readonly address: EthAddress;
  private readonly gateway: GetContractReturnType<typeof DepositGatewayAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.gateway = getContract({ address, abi: DepositGatewayAbi, client });
  }

  getContract(): GetContractReturnType<typeof DepositGatewayAbi, ViemClient> {
    return this.gateway;
  }

  async rollupVersion(): Promise<bigint> {
    return await this.gateway.read.rollupVersion();
  }
}
