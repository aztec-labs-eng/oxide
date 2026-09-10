import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { CheckpointNumber, type EpochNumber } from '@aztec/foundation/branded-types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  type Address,
  type GetContractReturnType,
  type Hex,
  encodeAbiParameters,
  encodeFunctionData,
  getAbiItem,
  getContract,
} from 'viem';

import { PoolAbi } from './artifacts.js';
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

export interface L1Operation {
  target: Address;
  payoutToken: Address;
  calldata: Hex;
}

/** Prepare a relayer operation from requests built against the source deployment. Performs no L1 writes. */
export function encodeProcessWithdrawalsOperation(args: {
  pool: Address;
  portal: Address;
  payoutToken: Address;
  subsidyManager: Address;
  withdrawals: ProcessWithdrawalRequest[];
}): L1Operation {
  if (args.withdrawals.length === 0) {
    throw new Error('At least one withdrawal request is required.');
  }
  return {
    target: args.pool,
    payoutToken: args.payoutToken,
    calldata: encodeFunctionData({
      abi: PoolAbi,
      functionName: 'processWithdrawals',
      args: [args.portal, args.subsidyManager, args.withdrawals.map(toProcessWithdrawalRequestArgs)],
    }),
  };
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

/** The `ProcessWithdrawalRequest[]` parameter of `processWithdrawals`; the splice re-encodes just this. */
const WITHDRAWALS_ARG = getAbiItem({ abi: PoolAbi, name: 'processWithdrawals' }).inputs[2];

/**
 * `Pool.processWithdrawals` calldata with an empty batch, which is what a withdrawal broadcast carries: the wallet
 * cannot know the withdrawal's fields (`randomness` is drawn in the circuit, and the witness needs the Outbox), so
 * the relayer fills the batch in with {@link spliceWithdrawalRequest} once the burn's message is consumable.
 */
export function encodeWithdrawalBroadcast(portal: EthAddress, subsidyManager: EthAddress): Hex {
  return encodeFunctionData({
    abi: PoolAbi,
    functionName: 'processWithdrawals',
    args: [portal.toString(), subsidyManager.toString(), []],
  });
}

/**
 * Turn the broadcast's empty batch into a one-entry batch. ABI-correct because `_withdrawals` is the only dynamic
 * parameter, so its head offset does not move: the tail's zero length word is replaced by the array's own encoding
 * with its leading offset word dropped.
 */
export function spliceWithdrawalRequest(broadcast: Buffer, request: ProcessWithdrawalRequest): Hex {
  const lengthWordAt = broadcast.length - 32;
  if (lengthWordAt < 4 || !broadcast.subarray(lengthWordAt).every(byte => byte === 0)) {
    throw new Error('withdrawal broadcast does not end in an empty batch length word');
  }
  const encoded = encodeAbiParameters([WITHDRAWALS_ARG], [[toProcessWithdrawalRequestArgs(request)]]);
  const tail = Buffer.from(encoded.slice(2), 'hex').subarray(32);
  return `0x${Buffer.concat([broadcast.subarray(0, lengthWordAt), tail]).toString('hex')}`;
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
