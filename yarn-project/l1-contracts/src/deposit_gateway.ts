import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { DepositGatewayAbi } from './artifacts.js';

/** Typed handle for a Portal's SIPA deposit gateway. */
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

  @memoize
  async portal(): Promise<EthAddress> {
    return EthAddress.fromString(await this.gateway.read.PORTAL());
  }

  @memoize
  async token(): Promise<EthAddress> {
    return EthAddress.fromString(await this.gateway.read.TOKEN());
  }

  @memoize
  async accountRegistry(): Promise<EthAddress> {
    return EthAddress.fromString(await this.gateway.read.ACCOUNT_REGISTRY());
  }

  @memoize
  async rollupVersion(): Promise<bigint> {
    return await this.gateway.read.ROLLUP_VERSION();
  }
}
