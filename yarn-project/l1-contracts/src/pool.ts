import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import type { Fr } from '@aztec/foundation/curves/bn254';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import { type GetContractReturnType, type Hex, decodeFunctionData, encodeFunctionData, getContract } from 'viem';

import { PoolAbi } from './artifacts.js';
import { decodeK1NoteSignature, encodeK1NoteSignature } from './k1_note_signature.js';
import {
  WITHDRAW_SELECTOR,
  decodeWithdrawCall,
  encodeWithdrawCall,
  encodeWithdrawPolicyData,
} from './withdraw_calldata.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

export interface RewardContext {
  operationSelector: Hex;
  epochNumber: EpochNumber;
  messageLeafIndex: bigint;
  pathLength: bigint;
  tip: bigint;
  policyData: Hex;
}
export interface ProcessWithdrawalRequest {
  processData: Hex;
  subsidyContext: RewardContext;
}
export interface ProverClaim {
  claimData: Hex;
  path: Hex[];
  proofLength: bigint;
  checkpointNumber: CheckpointNumber;
  subsidyContext: RewardContext;
}

export interface FirstProverRecordedEvent {
  checkpointNumber: CheckpointNumber;
  prover: EthAddress;
  l1BlockNumber: bigint;
}

/** What only exists once the burn is proven: the outbox membership witness plus the TEE's finalization. */
export interface WithdrawalCompletion {
  epochNumber: EpochNumber;
  /** Partial-proof depth of the root the witness was built against. */
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  path: Fr[];
  /** Checkpoint whose archive the finalization signature anchors. */
  checkpointNumber: number;
  /** 32 bytes. */
  withdrawalId: Hex;
  /** 65-byte finalization signature. */
  teeSignature: Hex;
}

/** The whole withdrawal as one `Pool.processWithdrawals` entry, completed when the burn is already proven. */
export function buildWithdrawalRequest(
  withdrawal: WithdrawalRecord,
  completion?: WithdrawalCompletion,
): ProcessWithdrawalRequest {
  const { l1Recipient, amount, processorTip, proverTip } = withdrawal;
  return {
    processData: encodeWithdrawCall({
      content: withdrawal,
      epochNumber: completion ? BigInt(completion.epochNumber) : 0n,
      numCheckpointsInEpoch: completion?.numCheckpointsInEpoch ?? 0n,
      leafIndex: completion?.leafIndex ?? 0n,
      path: completion?.path ?? [],
      checkpointNumber: completion ? BigInt(completion.checkpointNumber) : 0n,
      withdrawalId: completion?.withdrawalId ?? `0x${'00'.repeat(32)}`,
      // Without a completion the slot carries the creation signature instead, which is what makes the
      // withdrawal recoverable from the broadcast alone. The two lengths tell the two forms apart.
      teeSignature: completion?.teeSignature ?? encodeK1NoteSignature(withdrawal.signature),
    }),
    subsidyContext: {
      operationSelector: WITHDRAW_SELECTOR,
      epochNumber: completion?.epochNumber ?? EpochNumber(0),
      messageLeafIndex: completion?.leafIndex ?? 0n,
      pathLength: BigInt(completion?.path.length ?? 0),
      tip: processorTip,
      policyData: encodeWithdrawPolicyData(l1Recipient, amount - processorTip - proverTip),
    },
  };
}

/**
 * `Pool.processWithdrawals` calldata carrying this one withdrawal, which is what a withdrawal broadcast holds.
 * Everything the wallet cannot know yet — the outbox witness, the anchor checkpoint and the TEE's finalization —
 * is left zeroed for {@link completeWithdrawalOperation} to fill once the burn's message is consumable.
 */
export function encodeWithdrawalOperation(args: {
  portal: EthAddress;
  subsidyManager: EthAddress;
  withdrawal: WithdrawalRecord;
}): Hex {
  return encodeProcessWithdrawals(args.portal, args.subsidyManager, buildWithdrawalRequest(args.withdrawal));
}

/**
 * Read the withdrawal back out of a broadcast {@link encodeWithdrawalOperation} produced. Throws on anything else,
 * which is how a broadcast that no finaliser can complete is recognised.
 */
export function decodeWithdrawalOperation(calldata: Buffer | Hex): {
  portal: EthAddress;
  subsidyManager: EthAddress;
  withdrawal: WithdrawalRecord;
} {
  const decoded = decodeFunctionData({
    abi: PoolAbi,
    data: typeof calldata === 'string' ? calldata : (`0x${calldata.toString('hex')}` as Hex),
  });
  if (decoded.functionName !== 'processWithdrawals') {
    throw new Error(`Expected a Pool.processWithdrawals call, got ${decoded.functionName}`);
  }
  const [portal, subsidyManager, batch] = decoded.args;
  if (batch.length !== 1) {
    throw new Error(`Expected a one-entry withdrawal batch, got ${batch.length} entries`);
  }
  const call = decodeWithdrawCall(batch[0].processData);
  const zeroed: [string, bigint][] = [
    ['epochNumber', call.epochNumber],
    ['numCheckpointsInEpoch', call.numCheckpointsInEpoch],
    ['leafIndex', call.leafIndex],
    ['path.length', BigInt(call.path.length)],
    ['checkpointNumber', call.checkpointNumber],
    ['withdrawalId', BigInt(call.withdrawalId)],
  ];
  for (const [field, value] of zeroed) {
    if (value !== 0n) {
      throw new Error(`Expected an uncompleted withdrawal operation, but ${field} is ${value}`);
    }
  }
  return {
    portal: EthAddress.fromString(portal),
    subsidyManager: EthAddress.fromString(subsidyManager),
    withdrawal: { ...call.content, signature: decodeK1NoteSignature(call.teeSignature) },
  };
}

/** Rebuild a broadcast withdrawal operation as the settling call, with the proof the Pool and Portal verify. */
export function completeWithdrawalOperation(calldata: Buffer | Hex, completion: WithdrawalCompletion): Hex {
  const { portal, subsidyManager, withdrawal } = decodeWithdrawalOperation(calldata);
  return encodeProcessWithdrawals(portal, subsidyManager, buildWithdrawalRequest(withdrawal, completion));
}

function encodeProcessWithdrawals(
  portal: EthAddress,
  subsidyManager: EthAddress,
  request: ProcessWithdrawalRequest,
): Hex {
  return encodeFunctionData({
    abi: PoolAbi,
    functionName: 'processWithdrawals',
    args: [portal.toString(), subsidyManager.toString(), [toProcessWithdrawalRequestArgs(request)]],
  });
}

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

  async firstProver(
    checkpointNumber: CheckpointNumber,
    options: { blockNumber?: bigint; strict?: boolean } = {},
  ): Promise<EthAddress> {
    return EthAddress.fromString(await this.pool.read.$firstProver([BigInt(checkpointNumber)], options));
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

  async registerPortal(portal: EthAddress, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this._writeToPool(cw => cw.registerPortal([portal.toString()]), options);
  }

  /**
   * Best-effort batch: a withdrawal whose Portal call reverts is skipped and the tx still succeeds.
   *
   * That makes `eth_estimateGas` unsound here. The node binary-searches for the smallest limit at which the tx
   * succeeds, and a limit too small for the Portal call still "succeeds" — the inner call runs out of gas, the Pool
   * catches it, and the batch settles nothing. Pass an explicit `options.gas` whenever the entries must actually
   * land, sized for the real per-op cost rather than for whatever estimation returns.
   */
  async processWithdrawals(
    portal: EthAddress,
    subsidyManager: EthAddress,
    withdrawals: ProcessWithdrawalRequest[],
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      (cw, txOptions) =>
        cw.processWithdrawals(
          [portal.toString(), subsidyManager.toString(), withdrawals.map(toProcessWithdrawalRequestArgs)],
          txOptions,
        ),
      options,
    );
  }

  async processProverClaims(
    portal: EthAddress,
    subsidyManager: EthAddress,
    claims: ProverClaim[],
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this._writeToPool(
      cw => cw.processProverClaims([portal.toString(), subsidyManager.toString(), claims.map(toProverClaimArgs)]),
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
    checkpointNumber: BigInt(c.checkpointNumber),
    subsidyContext: toRewardContextArgs(c.subsidyContext),
  };
}

export function toRewardContextArgs(ctx: RewardContext) {
  return {
    operationSelector: ctx.operationSelector,
    epochNumber: BigInt(ctx.epochNumber),
    messageLeafIndex: ctx.messageLeafIndex,
    pathLength: ctx.pathLength,
    tip: ctx.tip,
    policyData: ctx.policyData,
  };
}
