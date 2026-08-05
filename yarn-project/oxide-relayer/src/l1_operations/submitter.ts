import type { EthAddress } from '@aztec/aztec.js/addresses';
import { type IL1TxStore, type L1TxState, TerminalTxUtilsState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import type { Hex } from 'viem';

import type { L1OperationsSubmissionConfig } from '../cli/config.js';
import { EXECUTOR_MIN_PAYOUT, buildExecutorCall } from '../executor_call.js';
import type { L1OperationTxLink, PendingL1Operation, PendingL1OperationReason, StateStore } from '../state/types.js';

export interface L1OperationSubmitterDeps {
  /** OperationExecutor deployment the relayer executes through. */
  executor: EthAddress;
  l1TxUtils: QueuedL1TxUtils;
  l1TxStore: IL1TxStore;
  store: StateStore;
  /** Submit with `minPayout = 0`: execute the operation even when it pays nothing. */
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas` (wei); operations above it are deferred. */
  maxFeePerGas?: bigint;
  config: L1OperationsSubmissionConfig;
  logger?: Logger;
  /** Injectable clock for deterministic backoff in tests. */
  dateProvider?: DateProvider;
}

/** Per-poll outcome counts, mostly for tests and logging. */
export interface L1OperationRunSummary {
  confirmed: number;
  submitted: number;
  dropped: number;
  deferred: number;
}

/**
 * Polls due L1 operations and submits them through the executor with an on-chain payment assertion.
 *
 * The submitted transaction pins `minPayout = 1`, so it reverts instead of executing unpaid when raced or when
 * the payout vanishes; submitted via a private mempool (Flashbots Protect) that revert is dropped for free.
 * `estimateGas` of the exact calldata is the free revert filter: a reverting estimate burns one retry attempt
 * and the operation is dropped once the budget is spent. With `allowUnprofitable` the floor is pinned to zero
 * instead, so zero-payout operations still execute; the executor stays as the operation channel itself.
 */
export class L1OperationSubmitter {
  private readonly log: Logger;
  private readonly dateProvider: DateProvider;

  constructor(private readonly deps: L1OperationSubmitterDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-submitter');
    this.dateProvider = deps.dateProvider ?? new DateProvider();
  }

  async runOnce(): Promise<L1OperationRunSummary> {
    const summary: L1OperationRunSummary = { confirmed: 0, submitted: 0, dropped: 0, deferred: 0 };
    const due = await this.deps.store.listPendingL1Operations({ dueAt: this.now() });
    if (due.length === 0) {
      return summary;
    }

    this.log.info('Processing due L1 operations', { event: 'l1_operation_poll', dueCount: due.length });
    for (const operation of due) {
      await this.processOperation(operation, summary);
    }
    return summary;
  }

  private async processOperation(operation: PendingL1Operation, summary: L1OperationRunSummary): Promise<void> {
    // Reconcile an in-flight tx before considering a fresh send.
    const link = await this.deps.store.getL1OperationTxLink(operation.operationId);
    if (link) {
      const handled = await this.reconcile(operation, link, summary);
      if (handled) {
        return;
      }
      // Link cleared (terminal failure or stale): fall through to a fresh evaluation.
    }

    // The exact calldata that will be broadcast: the payment floor is asserted on-chain, so estimation doubles
    // as the free revert filter (already executed, invalid, or unpaid under a positive floor).
    const call = buildExecutorCall({
      executor: this.deps.executor,
      target: operation.target,
      data: `0x${operation.calldata.toString('hex')}`,
      payoutToken: operation.payoutToken,
      minPayout: this.deps.allowUnprofitable ? 0n : EXECUTOR_MIN_PAYOUT,
    });

    let gasLimit: bigint;
    try {
      gasLimit = await this.deps.l1TxUtils.estimateGas(this.deps.l1TxUtils.getSenderAddress().toString(), call);
    } catch (err) {
      await this.handleEstimateFailure(operation, err, summary);
      return;
    }

    let gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    try {
      const price = await this.deps.l1TxUtils.getGasPrice();
      gasPrice = { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
    } catch (err) {
      this.log.warn('L1 operation gas price lookup failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'evaluation_error',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary);
      return;
    }

    if (this.deps.maxFeePerGas !== undefined && gasPrice.maxFeePerGas > this.deps.maxFeePerGas) {
      this.log.info('L1 operation deferred by gas price cap', {
        event: 'l1_operation_deferred',
        cause: 'gas_too_high',
        maxFeePerGas: gasPrice.maxFeePerGas.toString(),
        ...operationLogFields(operation),
      });
      await this.defer(operation, 'gas_too_high', summary);
      return;
    }

    await this.broadcast(operation, call.data, gasLimit, gasPrice, summary);
  }

  private async broadcast(
    operation: PendingL1Operation,
    data: Hex,
    gasLimit: bigint,
    gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    summary: L1OperationRunSummary,
  ): Promise<void> {
    const l1TxUtils = this.deps.l1TxUtils;
    try {
      const { txHash, state } = await l1TxUtils.sendTransactionWithGasPrice(
        { to: this.deps.executor.toString(), data },
        { gasLimit },
        gasPrice,
      );
      await this.deps.store.upsertL1OperationTxLink({
        operationId: operation.operationId,
        account: l1TxUtils.getSenderAddress().toString().toLowerCase(),
        stateId: state.id,
        txHash,
        submittedAt: this.now(),
      });
      this.log.info('Submitted L1 operation', {
        event: 'l1_operation_submitted',
        txHash,
        nonce: state.nonce,
        gasLimit: gasLimit.toString(),
        ...operationLogFields(operation),
      });
      void l1TxUtils.monitor(state).catch(err =>
        this.log.error('L1 tx monitor failed', err, {
          event: 'l1_operation_monitor_error',
          txHash,
          nonce: state.nonce,
          ...operationLogFields(operation),
        }),
      );
      summary.submitted++;
      // Back off so the tx has time to confirm before the next reconcile.
      await this.defer(operation, undefined, summary, { countDeferred: false });
    } catch (err) {
      this.log.warn('L1 operation broadcast failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'broadcast_failed',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary);
    }
  }

  /**
   * Reconcile an operation against its persisted L1TxState. Returns true when the operation was handled.
   * Returns false when the link was cleared.
   */
  private async reconcile(
    operation: PendingL1Operation,
    link: L1OperationTxLink,
    summary: L1OperationRunSummary,
  ): Promise<boolean> {
    const state = await this.deps.l1TxStore.loadState(link.account, link.stateId);
    if (!state) {
      await this.deps.store.deleteL1OperationTxLink(operation.operationId);
      return false;
    }

    if (!TerminalTxUtilsState.includes(state.status)) {
      this.log.info('L1 operation tx still pending', {
        event: 'l1_operation_tx_pending',
        txHash: link.txHash,
        nonce: state.nonce,
        status: state.status,
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary, { countDeferred: false });
      return true;
    }

    await this.deps.store.deleteL1OperationTxLink(operation.operationId);

    if (isMinedSuccess(state)) {
      await this.deps.store.setL1OperationStatus(operation.operationId, 'executed');
      summary.confirmed++;
      this.log.info('L1 operation executed on L1', {
        event: 'l1_operation_executed',
        txHash: link.txHash,
        nonce: state.nonce,
        ...operationLogFields(operation),
      });
      return true;
    }

    // A dropped tx (private mempools drop reverting txs silently) or an on-chain revert: re-evaluate from scratch.
    this.log.warn('L1 operation tx finished without success; will re-evaluate', {
      event: 'l1_operation_tx_failed',
      txHash: link.txHash,
      nonce: state.nonce,
      status: state.status,
      receiptStatus: state.receipt?.status,
      ...operationLogFields(operation),
    });
    return false;
  }

  /**
   * A reverting estimate usually means the operation was executed by someone else, was never valid, or pays
   * nothing under a positive floor; either way it burns one attempt and the operation is dropped once the
   * retry budget is spent.
   */
  private async handleEstimateFailure(
    operation: PendingL1Operation,
    err: unknown,
    summary: L1OperationRunSummary,
  ): Promise<void> {
    const attempts = operation.attempts + 1;
    if (attempts >= this.deps.config.maxRetries) {
      await this.deps.store.setL1OperationStatus(operation.operationId, 'dropped');
      summary.dropped++;
      this.log.warn('L1 operation dropped after exhausting simulation retries', {
        event: 'l1_operation_dropped',
        attempts,
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      return;
    }
    this.log.info('L1 operation simulation reverted; deferring', {
      event: 'l1_operation_deferred',
      cause: 'simulation_reverted',
      attempts,
      error: errMessage(err),
      ...operationLogFields(operation),
    });
    await this.defer(operation, 'simulation_reverted', summary, { incrementAttempts: true });
  }

  private async defer(
    operation: PendingL1Operation,
    reason: PendingL1OperationReason | undefined,
    summary: L1OperationRunSummary,
    opts: { countDeferred?: boolean; incrementAttempts?: boolean } = {},
  ): Promise<void> {
    const now = this.now();
    await this.deps.store.updatePendingL1OperationRetry(operation.operationId, {
      lastCheckedAt: now,
      nextCheckAt: new Date(now.getTime() + this.deps.config.retryBackoffMs),
      lastReason: reason,
      incrementAttempts: opts.incrementAttempts,
    });
    if (opts.countDeferred !== false) {
      summary.deferred++;
    }
  }

  private now(): Date {
    return this.dateProvider.nowAsDate();
  }
}

function isMinedSuccess(state: L1TxState): boolean {
  if (state.status !== TxUtilsState.MINED) {
    return false;
  }
  // An UnknownMinedTxError path persists MINED with no receipt; treat that as ambiguous (re-evaluate) to be safe --
  // a real success makes the next estimate revert and the operation is dropped through the retry budget.
  return state.receipt?.status === 'success';
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function operationLogFields(operation: PendingL1Operation): { operationId: string; target: string } {
  return {
    operationId: operation.operationId,
    target: operation.target.toString().toLowerCase(),
  };
}
