import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, encodeFunctionData, getContract } from 'viem';

import { DepositRouterAbi, OxidePortalAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

/** Mirrors `IOxidePortal.WithdrawContent`. */
export interface WithdrawContent {
  recipient: Hex;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: bigint;
}

/** Mirrors `IOxidePortal.WithdrawArgs`. */
export interface WithdrawArgs {
  content: WithdrawContent;
  epochNumber: bigint;
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  path: Hex[];
  checkpointNumber: bigint;
  withdrawalId: Hex;
  teeSignature: Hex;
}

/** Mirrors `IOxidePortal.RefundFrozenNotesArgs`. */
export interface RefundFrozenNotesArgs {
  recipient: Hex;
  amount: bigint;
  processorTip: bigint;
  nullifiers: Hex[];
  proof: Hex;
  teeSignature: Hex;
}

/** Mirrors `IOxidePortal.RefundFrozenDepositArgs`. */
export interface RefundFrozenDepositArgs {
  recipient: Hex;
  amount: bigint;
  processorTip: bigint;
  siloedNullifier: Hex;
  proof: Hex;
  teeSignature: Hex;
}

/** Mirrors `IOxidePortal.RefundUnprocessedDepositArgs`. */
export interface RefundUnprocessedDepositArgs {
  recipient: Hex;
  amount: bigint;
  processorTip: bigint;
  siloedNullifier: Hex;
  messageHash: Hex;
  messageLeafIndex: bigint;
  inboxSiblingPath: Hex[];
  proof: Hex;
  teeSignature: Hex;
}

/** Mirrors `IOxidePortal.ProverClaimArgs`. */
export interface ProverClaimArgs {
  content: WithdrawContent;
  checkpointNumber: bigint;
  withdrawalId: Hex;
  teeSignature: Hex;
}

export interface ProcessWithdrawalRequest {
  args: WithdrawArgs;
}
export interface RefundFrozenNotesRequest {
  args: RefundFrozenNotesArgs;
}
export interface RefundFrozenDepositRequest {
  args: RefundFrozenDepositArgs;
}
export interface RefundUnprocessedDepositRequest {
  args: RefundUnprocessedDepositArgs;
}
/** TS wrapper around DepositRouter.sol */
export class DepositRouterContract {
  public readonly address: EthAddress;
  private readonly depositRouter: GetContractReturnType<typeof DepositRouterAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.depositRouter = getContract({ address, abi: DepositRouterAbi, client });
  }

  getContract(): GetContractReturnType<typeof DepositRouterAbi, ViemClient> {
    return this.depositRouter;
  }

  @memoize
  async rollup(): Promise<EthAddress> {
    return EthAddress.fromString(await this.depositRouter.read.ROLLUP());
  }

  @memoize
  async outbox(): Promise<EthAddress> {
    return EthAddress.fromString(await this.depositRouter.read.OUTBOX());
  }

  @memoize
  async depositFee(): Promise<bigint> {
    return await this.depositRouter.read.DEPOSIT_FEE();
  }

  // ─── write plumbing ────────────────────────────────────────────────────────────────────────

  private writeClient(): ExtendedViemWalletClient {
    if (!isExtendedClient(this.client)) {
      throw new Error('DepositRouterContract: this method requires an ExtendedViemWalletClient');
    }
    return this.client;
  }

  private async _writeToDepositRouter(
    func: (
      contractWrite: GetContractReturnType<typeof DepositRouterAbi, ExtendedViemWalletClient>['write'],
      txOptions: { gas?: bigint },
    ) => Promise<Hex>,
    options: WriteOptions,
  ): Promise<ContractWriteResult> {
    const client = this.writeClient();
    const writeContract = getContract({ address: this.address.toString(), abi: DepositRouterAbi, client });
    const txHash = await func(writeContract.write, { gas: options.gas });
    return maybeWaitForReceipt(client, txHash, options);
  }
}
export function toProcessWithdrawalRequestArgs(w: ProcessWithdrawalRequest) {
  return encodeFunctionData({ abi: OxidePortalAbi, functionName: 'processWithdrawal', args: [w.args] });
}

export function toRefundFrozenNotesRequestArgs(request: RefundFrozenNotesRequest) {
  return encodeFunctionData({ abi: OxidePortalAbi, functionName: 'processRefundFrozenNotes', args: [request.args] });
}

export function toRefundFrozenDepositRequestArgs(request: RefundFrozenDepositRequest) {
  return encodeFunctionData({ abi: OxidePortalAbi, functionName: 'processRefundFrozenDeposit', args: [request.args] });
}

export function toRefundUnprocessedDepositRequestArgs(request: RefundUnprocessedDepositRequest) {
  return encodeFunctionData({
    abi: OxidePortalAbi,
    functionName: 'processRefundUnprocessedDeposit',
    args: [request.args],
  });
}
