import type { EthAddress } from '@aztec/aztec.js/addresses';
import { type IL1TxStore, type L1TxState, TerminalTxUtilsState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';
import { OperationExecutorAbi } from '@oxide/l1-contracts';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import { type Hex, encodeFunctionData } from 'viem';

import type { L1OperationsSubmissionConfig } from '../cli/config.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { L1OperationTxLink, PendingL1Operation, PendingL1OperationReason, StateStore } from '../state/types.js';
import { txStillOccupiesNonce } from '../tx_still_occupies_nonce.js';

export interface L1OperationSubmitterDeps {
  /** OperationExecutor deployment the relayer executes through. */
  executor: EthAddress;
  l1TxUtils: QueuedL1TxUtils;
  l1TxStore: IL1TxStore;
  store: StateStore;
  priceOracle: PriceOracle;
  /** Submit operations even when unprofitable; shared with the other submission policies. */
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas` (wei); operations above it are deferred. */
  maxFeePerGas?: bigint;
  config: L1OperationsSubmissionConfig;
  telemetry?: RelayerTelemetry;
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
 * Polls due L1 operations, quotes each through the executor, and submits the profitable ones.
 *
 * An `eth_call` of `OperationExecutor.execute` with `minPayout = 0` returns the payout the operation yields right
 * now. The submitted transaction pins `minPayout` to its own break-even — gas limit times the maxFeePerGas it is
 * sent with, converted into the payout token through the price oracle — so it reverts instead of executing at a
 * loss when raced or when the payout shrinks. Pointing the relayer's L1 RPC at a private mempool (e.g. Flashbots
 * Protect) makes those reverts free.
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

    let payout: bigint;
    try {
      payout = await this.quotePayout(operation);
    } catch (err) {
      await this.handleQuoteFailure(operation, err, summary);
      return;
    }

    let gasLimit: bigint;
    let gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    let minPayout = 0n;
    try {
      // Estimate against a zero floor: the execution path is identical, and estimation cannot be raced into
      // a revert by a payout change between the quote and here.
      gasLimit = await this.deps.l1TxUtils.estimateGas(this.deps.l1TxUtils.getSenderAddress().toString(), {
        to: this.deps.executor.toString(),
        data: this.executeCalldata(operation, 0n),
      });
      const price = await this.deps.l1TxUtils.getGasPrice();
      gasPrice = { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
      if (!this.deps.allowUnprofitable) {
        // Break-even for the exact tx being sent, in payout-token units, rounded up so the floor is never
        // underestimated.
        minPayout = await this.deps.priceOracle.getTokenAmountForNative(
          operation.payoutToken,
          gasLimit * gasPrice.maxFeePerGas,
          true,
        );
      }
    } catch (err) {
      this.log.warn('L1 operation gas/floor evaluation failed; deferring', {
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

    if (payout < minPayout) {
      this.log.info('L1 operation deferred by payout floor', {
        event: 'l1_operation_deferred',
        cause: 'unprofitable',
        payout: payout.toString(),
        minPayout: minPayout.toString(),
        ...operationLogFields(operation),
      });
      await this.defer(operation, 'unprofitable', summary);
      return;
    }

    await this.broadcast(operation, this.executeCalldata(operation, minPayout), payout, gasLimit, gasPrice, summary);
  }

  private async broadcast(
    operation: PendingL1Operation,
    data: Hex,
    payout: bigint,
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
        payout: payout.toString(),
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
      this.deps.telemetry?.l1OperationOutcome('submitted');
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

    // Hold the link while a timed-out tx still occupies its nonce; re-sending would stack a duplicate behind it.
    if (await txStillOccupiesNonce(this.deps.l1TxUtils.client, link.account, state)) {
      this.deps.telemetry?.txStuckDetected('l1_operation');
      await this.defer(operation, undefined, summary, { countDeferred: false });
      return true;
    }

    await this.deps.store.deleteL1OperationTxLink(operation.operationId);
    if (state.receipt) {
      this.deps.telemetry?.gasSpentWei('l1_operation', state.receipt.gasUsed * state.receipt.effectiveGasPrice);
    }

    if (isMinedSuccess(state)) {
      await this.deps.store.setL1OperationStatus(operation.operationId, 'executed');
      summary.confirmed++;
      this.deps.telemetry?.l1OperationOutcome('confirmed');
      this.log.info('L1 operation executed on L1', {
        event: 'l1_operation_executed',
        txHash: link.txHash,
        nonce: state.nonce,
        ...operationLogFields(operation),
      });
      return true;
    }

    // A dropped tx (private mempools drop reverting txs silently) or an on-chain revert: re-evaluate from scratch.
    this.deps.telemetry?.l1OperationOutcome('failed');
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
   * A reverting quote usually means the operation was executed by someone else or was never valid; either way it
   * burns one attempt and the operation is dropped once the retry budget is spent.
   */
  private async handleQuoteFailure(
    operation: PendingL1Operation,
    err: unknown,
    summary: L1OperationRunSummary,
  ): Promise<void> {
    const attempts = operation.attempts + 1;
    if (attempts >= this.deps.config.maxRetries) {
      await this.deps.store.setL1OperationStatus(operation.operationId, 'dropped');
      summary.dropped++;
      this.deps.telemetry?.l1OperationOutcome('dropped');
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

  /** `eth_call` the exact execution with a zero floor: the return value is the payout the operation yields now. */
  private async quotePayout(operation: PendingL1Operation): Promise<bigint> {
    const { result } = await this.deps.l1TxUtils.client.simulateContract({
      address: this.deps.executor.toString(),
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [
        operation.target.toString(),
        `0x${operation.calldata.toString('hex')}`,
        operation.payoutToken.toString(),
        0n,
      ],
      account: this.deps.l1TxUtils.getSenderAddress().toString(),
    });
    return result;
  }

  private executeCalldata(operation: PendingL1Operation, minPayout: bigint): Hex {
    return encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [
        operation.target.toString(),
        `0x${operation.calldata.toString('hex')}`,
        operation.payoutToken.toString(),
        minPayout,
      ],
    });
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
      this.deps.telemetry?.l1OperationOutcome('deferred', reason ?? 'other');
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
  // a real success makes the next quote revert and the operation is dropped through the retry budget.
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
