import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import {
  BatchCall,
  type ContractFunctionInteraction,
  type WaitOpts,
  toSimulateOptions,
} from '@aztec-labs/aztec.js/contracts';
import type { FeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { padArrayEnd } from '@aztec-labs/foundation/collection';
import type { ContractArtifact } from '@aztec-labs/stdlib/abi';
import type { SimulationStats, TxReceipt } from '@aztec-labs/stdlib/tx';

import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import type { TokenOperation } from '@oxide/oxide-lib/types.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import {
  buildNoteSignatureCapsules,
  buildPublishDaCapsules,
  buildRecoveryChunkCapsules,
  buildSeedCapsule,
  buildStrictModeCapsule,
} from './capsules.js';
import type { ChainDataSource } from './chain_data_source.js';
import {
  assertFinalizationDataMatches,
  assertRecoveryChunksFitInTx,
  buildRecoveryData,
  buildSignedFinalizationData,
  buildSimulationFinalizationData,
} from './submitted_withdrawal.js';
import {
  type DepositSpendMetadataResolver,
  type SpendMetadataResolver,
  collectAccountingEffects,
  hydrateTokenOperation,
} from './token_operations_collector.js';
import type { RegisteredSignTokenOperationOutput, RegisteredTeeSigner } from './types.js';
import type { WithdrawalInTx } from './withdrawal_in_tx.js';

/** The part of the token bindings that the operation call builders use. */
export interface TokenOperationHandle {
  artifact: ContractArtifact;
  methods: {
    transfer(
      from: AztecAddress,
      to: AztecAddress,
      amount: bigint,
      meta: Fr[],
      authwitNonce: Fr,
    ): ContractFunctionInteraction;
    withdraw(
      from: AztecAddress,
      executor: EthAddress,
      userPayloadHash: Fr,
      amount: bigint,
      proverTip: bigint,
      authwitNonce: Fr,
    ): ContractFunctionInteraction;
    withdraw_batch(
      from: AztecAddress,
      executor: EthAddress,
      userPayloadHash: Fr,
      amounts: bigint[],
      proverTips: bigint[],
      authwitNonce: Fr,
    ): ContractFunctionInteraction;
  };
}

/** The part of the token bindings that {@link submit} uses. */
export interface TokenSubmitHandle extends TokenOperationHandle {
  address: AztecAddress;
  methods: TokenOperationHandle['methods'] & { publish_da(): ContractFunctionInteraction };
}

/**
 * Wallet + node context shared across submissions.
 */
export interface L2SubmitContext {
  wallet: Wallet;
  chain: ChainDataSource;
  /**
   * Fee payment for the submission; unset pays from the sender's own fee-juice balance. Configurable because the
   * deployment scripts pay the fee directly and the operation scripts use the FPC.
   */
  paymentMethod?: FeePaymentMethod;
}

export interface TransferOperation {
  kind: 'transfer';
  from: AztecAddress;
  to: AztecAddress;
  amount: bigint;
  meta?: Fr[];
  authwitNonce?: Fr;
}

/** A withdrawal through `executor`. The client encodes `userPayload` in the format of the executor. */
export interface WithdrawOperation {
  kind: 'withdraw';
  from: AztecAddress;
  executor: EthAddress;
  userPayload: Buffer;
  amount: bigint;
  proverTip: bigint;
  /**
   * Builds the call that broadcasts the finalization request of the withdrawal, so that any relayer can finalize it.
   * {@link submit} puts the call in the initiation tx and calls this function two times: for the simulation, with
   * finalization data of the final size that has zero randomness and a zero signature, and then with the signed data.
   * Without it, only the owner can finalize the withdrawal, from the recovery data.
   */
  buildFinalizationRequestCall?: (finalizationData: WithdrawalFinalizationData) => ContractFunctionInteraction;
  /** The memo of the withdrawal's recovery data (see `WithdrawalRecoveryData`). Empty if omitted. */
  recoveryMemo?: Buffer;
  authwitNonce?: Fr;
}

/**
 * Several withdrawals from one owner through one executor and payload, in one `withdraw_batch` call that the owner
 * authorizes once. On L1, each withdrawal is the same as the withdrawal of a {@link WithdrawOperation}.
 */
export interface WithdrawBatchOperation extends Pick<
  WithdrawOperation,
  'from' | 'executor' | 'userPayload' | 'authwitNonce'
> {
  kind: 'withdrawBatch';
  /**
   * The withdrawals, in the order that the token emits them. At least 1, and at most the length of the call's arrays.
   * Each amount is more than 0, because a 0 is an unused slot of the call.
   */
  withdrawals: Pick<WithdrawOperation, 'amount' | 'proverTip' | 'recoveryMemo'>[];
  /**
   * Builds the calls that broadcast the finalization requests of the withdrawals. `finalizationData[i]` belongs to
   * `withdrawals[i]`. One call can broadcast several requests. {@link submit} calls it as it calls
   * {@link WithdrawOperation.buildFinalizationRequestCall}.
   */
  buildFinalizationRequestCalls?: (finalizationData: WithdrawalFinalizationData[]) => ContractFunctionInteraction[];
}

/**
 * One operation within a submission's operation list. Each variant spends `from`'s notes in one `OxideTokenContract`
 * call; the portal assertions (deposits, withdrawals) the TEE balance invariant checks are inferred from the variants
 * present.
 */
export type Operation = TransferOperation | WithdrawOperation | WithdrawBatchOperation;

/**
 * Pipeline phases of {@link submit}, in order. `prove-and-send` re-executes the private calls inside the wallet
 * before broadcasting; the PXE serves that re-execution from cache when no block has landed since `simulate`.
 */
export type SubmitPhase = 'simulate' | 'hydrate' | 'prove-and-send';

/** A withdrawal of a {@link submit} tx. */
export interface SubmitResultWithdrawal extends WithdrawalInTx {
  /** Position of the withdrawal among the withdrawals of its tx. */
  withdrawalIndex: number;
}

export interface SubmitResult {
  receipt: TxReceipt;
  /** Fully hydrated and signed operation for this token (notes, withdrawals, deposits, etc.). */
  tokenOperation: TokenOperation;
  /** TEE signatures, indexed in operation order. */
  signOutput: RegisteredSignTokenOperationOutput;
  /** The withdrawals of this submission, in withdrawal index order. */
  withdrawals: SubmitResultWithdrawal[];
  /** PXE timings + node-call stats for the simulation pass; populated when `collectStats` is set. */
  simulationStats?: SimulationStats;
}

export function getTransferMetaLen(artifact: ContractArtifact): number {
  const meta = artifact.functions.find(f => f.name === 'transfer')?.parameters.find(p => p.name === 'meta');
  if (meta?.type.kind !== 'array') {
    throw new Error('transfer(meta) array parameter not found in contract artifact');
  }
  return meta.type.length;
}

function buildTransferCall(
  contract: TokenOperationHandle,
  op: TransferOperation,
  authwitNonce: Fr,
): ContractFunctionInteraction {
  const meta = op.meta ?? Array(getTransferMetaLen(contract.artifact)).fill(Fr.ZERO);
  return contract.methods.transfer(op.from, op.to, op.amount, meta, authwitNonce);
}

function buildWithdrawCall(
  contract: TokenOperationHandle,
  op: WithdrawOperation,
  authwitNonce: Fr,
): ContractFunctionInteraction {
  return contract.methods.withdraw(
    op.from,
    op.executor,
    getUserPayloadHash(op.userPayload),
    op.amount,
    op.proverTip,
    authwitNonce,
  );
}

/** The number of withdrawals that one `withdraw_batch` call can make. */
export function getMaxBatchWithdrawals(artifact: ContractArtifact): number {
  const amounts = artifact.functions.find(f => f.name === 'withdraw_batch')?.parameters.find(p => p.name === 'amounts');
  if (amounts?.type.kind !== 'array') {
    throw new Error('withdraw_batch(amounts) array parameter not found in contract artifact');
  }
  return amounts.type.length;
}

/** Throw if a declared withdrawal has no positive amount. The call would read it as an unused slot, and not emit it. */
function assertPositiveBatchAmounts({ withdrawals }: WithdrawBatchOperation): void {
  const index = withdrawals.findIndex(w => w.amount <= 0n);
  if (index !== -1) {
    throw new Error(`Withdrawal ${index} of the batch must have a positive amount`);
  }
}

function buildWithdrawBatchCall(
  contract: TokenOperationHandle,
  op: WithdrawBatchOperation,
  authwitNonce: Fr,
): ContractFunctionInteraction {
  const max = getMaxBatchWithdrawals(contract.artifact);
  if (op.withdrawals.length === 0 || op.withdrawals.length > max) {
    throw new Error(`A withdraw batch takes 1 to ${max} withdrawals, got ${op.withdrawals.length}`);
  }
  assertPositiveBatchAmounts(op);
  return contract.methods.withdraw_batch(
    op.from,
    op.executor,
    getUserPayloadHash(op.userPayload),
    padArrayEnd(
      op.withdrawals.map(w => w.amount),
      0n,
      max,
    ),
    padArrayEnd(
      op.withdrawals.map(w => w.proverTip),
      0n,
      max,
    ),
    authwitNonce,
  );
}

/** The token call of an operation. `authwitNonce` is 0 when the owner sends the call. */
export function buildOperationCall(
  contract: TokenOperationHandle,
  op: Operation,
  authwitNonce: Fr,
): ContractFunctionInteraction {
  switch (op.kind) {
    case 'transfer':
      return buildTransferCall(contract, op, authwitNonce);
    case 'withdraw':
      return buildWithdrawCall(contract, op, authwitNonce);
    case 'withdrawBatch':
      return buildWithdrawBatchCall(contract, op, authwitNonce);
  }
}

/**
 * The withdrawals of an operation, in the order that the token emits them. The withdrawals of a batch have no
 * `buildFinalizationRequestCall`, because the batch builds their requests together.
 */
export function withdrawalsOfOperation(op: Operation): WithdrawOperation[] {
  switch (op.kind) {
    case 'transfer':
      return [];
    case 'withdraw':
      return [op];
    case 'withdrawBatch': {
      assertPositiveBatchAmounts(op);
      const { from, executor, userPayload } = op;
      return op.withdrawals.map(withdrawal => ({ ...withdrawal, kind: 'withdraw', from, executor, userPayload }));
    }
  }
}

/**
 * The calls that broadcast the finalization requests of the operations, in operation order. `finalizationData` has one
 * entry for each of their withdrawals, in the order of {@link withdrawalsOfOperation}. Throws before it builds a call
 * if an entry is missing, extra, or not of its withdrawal.
 */
export function buildFinalizationRequestCalls(
  operations: Operation[],
  finalizationData: WithdrawalFinalizationData[],
): ContractFunctionInteraction[] {
  const declared = operations.map(withdrawalsOfOperation);
  assertFinalizationDataMatches(declared.flat(), finalizationData);
  let next = 0;
  return operations.flatMap((op, i) => {
    const start = next;
    next += declared[i].length;
    switch (op.kind) {
      case 'transfer':
        return [];
      case 'withdraw':
        return op.buildFinalizationRequestCall ? [op.buildFinalizationRequestCall(finalizationData[start])] : [];
      case 'withdrawBatch':
        return op.buildFinalizationRequestCalls?.(finalizationData.slice(start, next)) ?? [];
    }
  });
}

/**
 * A copy of the operation, for a caller that reads it in more than one pass. The owner authorizes the token call before
 * the simulation, and the finalization requests are built again after it. If the withdrawals, the payload or a memo
 * change in between, the requests no longer agree with the authorized call. Such changes do not reach the copy.
 */
export function snapshotOperation(op: Operation): Operation {
  const copyMemo = (memo?: Buffer) => memo && Buffer.from(memo);
  switch (op.kind) {
    case 'transfer':
      return { ...op, meta: op.meta && [...op.meta] };
    case 'withdraw':
      return { ...op, userPayload: Buffer.from(op.userPayload), recoveryMemo: copyMemo(op.recoveryMemo) };
    case 'withdrawBatch':
      return {
        ...op,
        userPayload: Buffer.from(op.userPayload),
        withdrawals: op.withdrawals.map(w => ({ ...w, recoveryMemo: copyMemo(w.recoveryMemo) })),
      };
  }
}

/**
 * The token calls of the operations, in operation order. A delegated call carries the owner's authwit. No call argument
 * depends on the TEE, because the recovery data comes in capsules. So the calls and their authwits are made once,
 * before the simulation, and both passes use them.
 */
async function buildOperationCalls(args: {
  wallet: Wallet;
  contract: TokenOperationHandle;
  from: AztecAddress;
  operations: Operation[];
}): Promise<ContractFunctionInteraction[]> {
  const { wallet, contract, from, operations } = args;
  return await Promise.all(
    operations.map(async op => {
      const delegated = !op.from.equals(from);
      const authwitNonce = delegated ? (op.authwitNonce ?? Fr.random()) : Fr.zero();
      const call = buildOperationCall(contract, op, authwitNonce);
      if (!delegated) {
        return call;
      }
      const authWitness = await wallet.createAuthWit(op.from, { caller: from, call: await call.getFunctionCall() });
      return call.with({ authWitnesses: [authWitness] });
    }),
  );
}

/**
 * Build, simulate, sign, and submit a batched operation against one token as a single tx.
 *
 * Every withdrawal emits its recovery data to its owner, and can broadcast its finalization request. Both carry the
 * finalization data, which is final only after the TEE signs. The simulation pass uses finalization data with zero
 * randomness and a zero signature, which has the final size, for the request and for the recovery chunk capsules. So
 * both passes run the same calls and emit the same number of recovery chunks.
 */
export async function submit(
  ctx: L2SubmitContext,
  from: AztecAddress,
  args: {
    contract: TokenSubmitHandle;
    signer: RegisteredTeeSigner;
    operations: Operation[];
    resolveSpendMetadata?: SpendMetadataResolver;
    resolveDepositSpendMetadata?: DepositSpendMetadataResolver;
    /**
     * Extra calls appended after the `Operation` calls in both the simulation and the real batch. Not covered by
     * the TEE signature (effects collection filters by the token contract address). Main use case: a broadcast to
     * relayers alongside a withdrawal.
     */
    teeUnsignedInteractions?: ContractFunctionInteraction[];
    /** Observability hook fired as the pipeline enters each {@link SubmitPhase}. */
    onPhase?: (phase: SubmitPhase) => void;
    /** Ask the wallet for simulation metadata; exposed as {@link SubmitResult.simulationStats}. */
    collectStats?: boolean;
    /** Mining-wait options for the final send (timeout, poll interval). */
    wait?: WaitOpts;
  },
): Promise<SubmitResult> {
  const {
    contract,
    signer,
    resolveSpendMetadata,
    resolveDepositSpendMetadata,
    teeUnsignedInteractions = [],
    onPhase,
    collectStats,
    wait,
  } = args;
  const operations = args.operations.map(snapshotOperation);
  if (operations.length === 0) {
    throw new Error('submit called with no operations');
  }
  const { wallet, chain } = ctx;

  // The token emits withdrawals in operation order, so withdrawal index `k` is the position in `withdrawOps`.
  const withdrawOps = operations.flatMap(withdrawalsOfOperation);
  assertRecoveryChunksFitInTx(withdrawOps);

  const operationCalls = await buildOperationCalls({ wallet, contract, from, operations });
  // Delegated owners' private state (account keys, notes) must be accessible while their account contracts
  // validate the authwits and their notes are spent.
  const additionalScopes = [
    ...new Map(operations.filter(op => !op.from.equals(from)).map(op => [op.from.toString(), op.from])).values(),
  ];

  /** The calls of one pass. `finalizationData[k]` belongs to withdrawal `k`. Each pass gives the batch its capsules. */
  const buildBatchCalls = (finalizationData: WithdrawalFinalizationData[]) => [
    ...operationCalls,
    ...teeUnsignedInteractions,
    ...buildFinalizationRequestCalls(operations, finalizationData),
  ];

  // Both passes use the same seed, so the token draws the same randomness in both.
  const seedCapsule = buildSeedCapsule(contract.address);

  // 1. Simulate.
  onPhase?.('simulate');
  const simFinalizationData = withdrawOps.map(buildSimulationFinalizationData);
  const simPayload = await new BatchCall(wallet, buildBatchCalls(simFinalizationData)).request({
    capsules: [
      seedCapsule,
      ...(await buildRecoveryChunkCapsules(contract.address, buildRecoveryData(withdrawOps, simFinalizationData))),
    ],
  });
  const simResult = await wallet.simulateTx(
    simPayload,
    toSimulateOptions({ from, additionalScopes, includeMetadata: collectStats }),
  );
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;

  // 2. Hydrate the token's effects into the operation that the TEE signs.
  onPhase?.('hydrate');
  const collected = collectAccountingEffects(contract.address, simResult.offchainEffects);
  const tokenOperation = await hydrateTokenOperation(chain, {
    tokenAddress: contract.address,
    teeRegistry: signer.teeRegistry,
    anchorBlockHeader,
    collected,
    resolveSpendMetadata,
    resolveDepositSpendMetadata,
  });

  // 3. Sign.
  const signOutput = await signer.signTokenOperation(tokenOperation);

  // 4. Fill in the signed randomness and signatures.
  const signedFinalizationData = buildSignedFinalizationData(withdrawOps, tokenOperation, signOutput);

  // 5. Prove and send.
  const capsules = [
    seedCapsule,
    buildStrictModeCapsule(contract.address),
    ...(await buildNoteSignatureCapsules(contract.address, collected, signOutput.signatures)),
    ...(await buildRecoveryChunkCapsules(contract.address, buildRecoveryData(withdrawOps, signedFinalizationData))),
  ];
  const realBatchCalls = [
    ...buildBatchCalls(signedFinalizationData),
    contract.methods
      .publish_da()
      .with({ capsules: buildPublishDaCapsules(contract.address, signOutput, await anchorBlockHeader.hash()) }),
  ];
  onPhase?.('prove-and-send');
  const { receipt } = await new BatchCall(wallet, realBatchCalls).send({
    from,
    additionalScopes,
    capsules,
    fee: ctx.paymentMethod && { paymentMethod: ctx.paymentMethod },
    wait,
  });

  return {
    receipt,
    tokenOperation,
    signOutput,
    withdrawals: signedFinalizationData.map((finalizationData, k) => ({
      txHash: receipt.txHash,
      withdrawalIndex: k,
      finalizationData,
    })),
    simulationStats: simResult.stats,
  };
}
