// High-level wrapper around the Atlatl `Pool` L1 contract.
import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { CheckpointNumber, type EpochNumber } from '@aztec/foundation/branded-types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  type GetContractReturnType,
  type Hex,
  type TransactionReceipt,
  type WatchContractEventReturnType,
  getContract,
} from 'viem';

import { PoolAbi } from './artifacts.js';
import type { ContractWriteResult, WriteOptions } from './oxide_portal.js';
import { waitForRpcHead } from './rpc_head.js';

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

/** Per-claim input to `Pool.processProverClaims`. `claimData` is opaque to the Pool and forwarded
 *  to the Portal's `consumeProverClaimContext` dispatcher. `path` is the Outbox membership proof
 *  for `subsidyContext.messageLeafIndex` under `subsidyContext.epochNumber`. `proofLength` is the
 *  (1-indexed) sub-epoch proof length the prover submitted in this epoch and is claiming as the
 *  shortest one covering the message's checkpoint. */
export interface ProverClaim {
  claimData: Hex;
  path: Hex[];
  proofLength: bigint;
  subsidyContext: RewardContext;
}

export interface FirstProverRecordedEvent {
  checkpointNumber: CheckpointNumber;
  prover: EthAddress;
  l1BlockNumber: bigint;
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

  @memoize
  async rollup(): Promise<EthAddress> {
    return EthAddress.fromString(await this.pool.read.ROLLUP());
  }

  @memoize
  async outbox(): Promise<EthAddress> {
    return EthAddress.fromString(await this.pool.read.OUTBOX());
  }

  async firstProver(checkpointNumber: CheckpointNumber): Promise<EthAddress> {
    return EthAddress.fromString(await this.pool.read.$firstProver([BigInt(checkpointNumber)]));
  }

  async claimed(portal: EthAddress, epoch: EpochNumber, leafId: bigint): Promise<boolean> {
    return await this.pool.read.$claimed([portal.toString(), BigInt(epoch), leafId]);
  }

  async getFirstProverRecordedEvents({
    prover,
    checkpointNumber,
    fromBlock,
    toBlock,
  }: {
    prover?: EthAddress;
    checkpointNumber?: CheckpointNumber;
    fromBlock?: bigint;
    toBlock?: bigint;
  } = {}): Promise<FirstProverRecordedEvent[]> {
    const args = {
      ...(prover ? { prover: prover.toString() } : {}),
      ...(checkpointNumber !== undefined ? { checkpointNumber: BigInt(checkpointNumber) } : {}),
    };
    const logs = await this.pool.getEvents.FirstProverRecorded(args, {
      fromBlock: fromBlock ?? 'earliest',
      toBlock: toBlock ?? 'latest',
      strict: true,
    });
    return logs.map(log => ({
      checkpointNumber: CheckpointNumber.fromBigInt(log.args.checkpointNumber!),
      prover: EthAddress.fromString(log.args.prover!),
      l1BlockNumber: log.blockNumber,
    }));
  }

  listenToFirstProverRecorded(callback: (args: FirstProverRecordedEvent) => unknown): WatchContractEventReturnType {
    return this.pool.watchEvent.FirstProverRecorded(
      {},
      {
        onLogs: logs => {
          for (const log of logs) {
            const args = log.args;
            if (args.checkpointNumber !== undefined && args.prover !== undefined) {
              callback({
                checkpointNumber: CheckpointNumber.fromBigInt(args.checkpointNumber),
                prover: EthAddress.fromString(args.prover),
                l1BlockNumber: log.blockNumber,
              });
            }
          }
        },
      },
    );
  }

  /** Bind a Portal to its underlying token so processors can target it through this Pool.
   *  Owner-only on the contract; the wrapper just relays. */
  async registerPortal(portal: EthAddress, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this._writeToPool(cw => cw.registerPortal([portal.toString()]), options);
  }

  /** Strict batch. Reverts the whole batch on any per-withdrawal failure. */
  async processWithdrawals(
    portal: EthAddress,
    subsidyManager: EthAddress,
    withdrawals: ProcessWithdrawalRequest[],
    minProcessorReward: bigint,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw =>
        cw.processWithdrawals([
          portal.toString(),
          subsidyManager.toString(),
          withdrawals.map(toProcessWithdrawalRequestArgs),
          minProcessorReward,
        ]),
      options,
    );
  }

  /** Best-effort batch. Skips failures, settles the successful withdrawals. */
  async processWithdrawalsAllowingSkip(
    portal: EthAddress,
    subsidyManager: EthAddress,
    withdrawals: ProcessWithdrawalRequest[],
    minProcessorReward: bigint,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw =>
        cw.processWithdrawalsAllowingSkip([
          portal.toString(),
          subsidyManager.toString(),
          withdrawals.map(toProcessWithdrawalRequestArgs),
          minProcessorReward,
        ]),
      options,
    );
  }

  /** Strict batch of prover claims. Reverts on any per-claim failure. Rewards ship to `prover`,
   *  not `msg.sender`, so anyone can relay the transaction. */
  async processProverClaims(
    portal: EthAddress,
    subsidyManager: EthAddress,
    prover: EthAddress,
    claims: ProverClaim[],
    minProverReward: bigint,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw =>
        cw.processProverClaims([
          portal.toString(),
          subsidyManager.toString(),
          prover.toString(),
          claims.map(toProverClaimArgs),
          minProverReward,
        ]),
      options,
    );
  }

  /** Best-effort batch of prover claims. Skips per-claim failures, settles the successful ones. */
  async processProverClaimsAllowingSkip(
    portal: EthAddress,
    subsidyManager: EthAddress,
    prover: EthAddress,
    claims: ProverClaim[],
    minProverReward: bigint,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw =>
        cw.processProverClaimsAllowingSkip([
          portal.toString(),
          subsidyManager.toString(),
          prover.toString(),
          claims.map(toProverClaimArgs),
          minProverReward,
        ]),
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

function toProcessWithdrawalRequestArgs(w: ProcessWithdrawalRequest) {
  return {
    processData: w.processData,
    subsidyContext: toRewardContextArgs(w.subsidyContext),
  };
}

export function toProverClaimArgs(c: ProverClaim) {
  return {
    claimData: c.claimData,
    path: c.path,
    proofLength: c.proofLength,
    subsidyContext: toRewardContextArgs(c.subsidyContext),
  };
}

export function toRewardContextArgs(ctx: RewardContext) {
  return {
    operationSelector: ctx.operationSelector,
    epochNumber: BigInt(ctx.epochNumber),
    checkpointNumber: BigInt(ctx.checkpointNumber),
    messageLeafIndex: ctx.messageLeafIndex,
    tip: ctx.tip,
  };
}
