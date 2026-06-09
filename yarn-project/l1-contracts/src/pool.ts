// High-level wrapper around the Atlatl `Pool` L1 contract.
import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import type { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, type TransactionReceipt, getContract } from 'viem';

import { PoolAbi } from './artifacts.js';
import { waitForRpcHead } from './rpc_head.js';
import type { ContractWriteResult, WriteOptions } from './tee_portal.js';

/** Portal-confirmed reward context the Pool checks against the caller-supplied subsidy context.
 *  Field order mirrors the Solidity struct so the wrapper just packs and ships. At processor
 *  call sites `tip` is the processor tip; at prover call sites it's the prover tip. */
export interface RewardContext {
  operationSelector: Hex;
  epochNumber: EpochNumber;
  checkpointNumber: CheckpointNumber;
  messageLeafIndex: bigint;
  tip: bigint;
}

/** Per-withdrawal input to `Pool.processWithdrawals`. `processData` is opaque to the Pool and
 *  forwarded to the Portal's `processWithdrawal` dispatcher. */
export interface ProcessWithdrawalRequest {
  processData: Hex;
  subsidyContext: RewardContext;
}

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

  /** Strict batch. Reverts the whole batch on any per-withdrawal failure. */
  async processWithdrawals(
    portal: EthAddress,
    withdrawals: ProcessWithdrawalRequest[],
    minProcessorReward: bigint,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw => cw.processWithdrawals([portal.toString(), withdrawals.map(toViemArgs), minProcessorReward]),
      options,
    );
  }

  /** Best-effort batch. Skips failures, settles the successful withdrawals. */
  async processWithdrawalsAllowingSkip(
    portal: EthAddress,
    withdrawals: ProcessWithdrawalRequest[],
    minProcessorReward: bigint,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw => cw.processWithdrawalsAllowingSkip([portal.toString(), withdrawals.map(toViemArgs), minProcessorReward]),
      options,
    );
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

function toViemArgs(w: ProcessWithdrawalRequest) {
  return {
    processData: w.processData,
    subsidyContext: {
      operationSelector: w.subsidyContext.operationSelector,
      epochNumber: BigInt(w.subsidyContext.epochNumber),
      checkpointNumber: BigInt(w.subsidyContext.checkpointNumber),
      messageLeafIndex: w.subsidyContext.messageLeafIndex,
      tip: w.subsidyContext.tip,
    },
  };
}
