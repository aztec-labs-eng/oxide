// High-level wrapper around the Atlatl `Pool` L1 contract. Today only the registration path is
// implemented on this branch — `processWithdrawals` / `claimProverRewards` and their TS plumbing
// land on `lw/pool_process_withdrawals`.
import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, type TransactionReceipt, getContract } from 'viem';

import { PoolAbi } from './artifacts.js';
import { waitForRpcHead } from './rpc_head.js';
import type { ContractWriteResult, WriteOptions } from './tee_portal.js';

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

  /** Bind a Portal to its underlying token so processors can target it through this Pool.
   *  Owner-only on the contract; the wrapper just relays. */
  async registerPortal(portal: EthAddress, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this._writeToPool(cw => cw.registerPortal([portal.toString()]), options);
  }

  // ─── write plumbing ────────────────────────────────────────────────────────────────────────

  private writeClient(): ExtendedViemWalletClient {
    if (!isExtendedClient(this.client)) {
      throw new Error('PoolContract: this method requires an ExtendedViemWalletClient');
    }
    return this.client;
  }

  private async _writeToPool(
    func: (contractWrite: GetContractReturnType<typeof PoolAbi, ExtendedViemWalletClient>['write']) => Promise<Hex>,
    options: WriteOptions,
  ): Promise<ContractWriteResult> {
    const client = this.writeClient();
    const writeContract = getContract({ address: this.address.toString(), abi: PoolAbi, client });
    const txHash = await func(writeContract.write);
    if (!options.waitForReceipt) {
      return { txHash, receipt: undefined };
    }
    const receipt: TransactionReceipt = await client.waitForTransactionReceipt({ hash: txHash });
    await waitForRpcHead(client, receipt.blockNumber);
    return { txHash, receipt };
  }
}
