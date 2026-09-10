import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { getContract } from 'viem';
import type { GetContractReturnType, Hex } from 'viem';

import { DepositGatewayAbi } from './artifacts.js';

/** TS wrapper around DepositGateway.sol — one rollup version's entry point for relayed SIPA deposits. */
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

  @memoize
  async portal(): Promise<EthAddress> {
    return EthAddress.fromString(await this.gateway.read.PORTAL());
  }

  @memoize
  async nameRegistry(): Promise<EthAddress> {
    return EthAddress.fromString(await this.gateway.read.NAME_REGISTRY());
  }

  @memoize
  async underlying(): Promise<EthAddress> {
    return EthAddress.fromString(await this.gateway.read.UNDERLYING());
  }
}
