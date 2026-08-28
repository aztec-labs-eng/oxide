import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { PoolAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

/** TS wrapper around Pool.sol */
export class PoolContract {
  public readonly address: EthAddress;
  private readonly pool: GetContractReturnType<typeof PoolAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.pool = getContract({ address, abi: PoolAbi, client });
  }

  getContract(): GetContractReturnType<typeof PoolAbi, ViemClient> {
    return this.pool;
  }

  @memoize
  async rollup(): Promise<EthAddress> {
    return EthAddress.fromString(await this.pool.read.ROLLUP());
  }

  @memoize
  async outbox(): Promise<EthAddress> {
    return EthAddress.fromString(await this.pool.read.OUTBOX());
  }

  async bindPortal(portal: EthAddress, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this._writeToPool(cw => cw.bindPortal([portal.toString()]), options);
  }

  /** Relay one withdrawal or refund through Pool. */
  async relayExit(processData: Hex, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this._writeToPool((cw, txOptions) => cw.relayExit([processData], txOptions), options);
  }

  // ─── write plumbing ────────────────────────────────────────────────────────────────────────

  private writeClient(): ExtendedViemWalletClient {
    if (!isExtendedClient(this.client)) {
      throw new Error('PoolContract: this method requires an ExtendedViemWalletClient');
    }
    return this.client;
  }

  private async _writeToPool(
    func: (
      contractWrite: GetContractReturnType<typeof PoolAbi, ExtendedViemWalletClient>['write'],
      txOptions: { gas?: bigint },
    ) => Promise<Hex>,
    options: WriteOptions,
  ): Promise<ContractWriteResult> {
    const client = this.writeClient();
    const writeContract = getContract({ address: this.address.toString(), abi: PoolAbi, client });
    const txHash = await func(writeContract.write, { gas: options.gas });
    return maybeWaitForReceipt(client, txHash, options);
  }
}
