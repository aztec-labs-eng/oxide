import type { EthAddress } from '@aztec/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import { OperationExecutorAbi } from '@oxide/l1-contracts';

import {
  type ChainlinkPriceOracle,
  EXECUTOR_MIN_PAYOUT_CALLDATA_GAS,
  type L1SubmissionBatchSender,
  type L1SubmissionBatcher,
  L1SubmissionType,
  type RelayerL1TxUtils,
  type SentL1Tx,
  enqueueL1Submission,
} from '@atlatl/atlatl-js';
import { type Hex, type TransactionReceipt, encodeFunctionData } from 'viem';

import type { L1OperationsSubmissionConfig } from '../cli/config.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { PendingL1Operation, PendingL1OperationReason, StateStore } from '../state/types.js';

export interface L1OperationSubmitterDeps {
  /** OperationExecutor deployment the relayer executes through. */
  executor: EthAddress;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  store: StateStore;
  priceOracle: ChainlinkPriceOracle;
  /** Submit operations even when unprofitable; shared with the other submission policies. */
  allowUnprofitable: boolean;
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
 * sent with, converted into DAI units through the price oracle — so it reverts instead of executing at a loss
 * when raced or when the payout shrinks. Those reverts are free on a chain with a Flashbots Protect endpoint,
 * because submission routes through it on its own (`relayer_submission.ts`).
 *
 * A poll broadcasts all prepared operations in its application batch before their monitors settle. Monitor results
 * update the store in the background. There is no persisted tx state; an operation whose process dies between mine
 * and status write is later marked `dropped` (its re-quote reverts through the retry budget) instead of `executed`.
 *
 * TODO(benesjan): the min profit check assumes every operation pays out in DAI. `weiToUSD` returns 18-decimal USD,
 * which is a payout-token amount only because DAI is USD-pegged with 18 decimals.
 */
export class L1OperationSubmitter {
  private readonly log: Logger;
  private readonly dateProvider: DateProvider;
  private readonly backgroundSummary: L1OperationRunSummary = { confirmed: 0, submitted: 0, dropped: 0, deferred: 0 };
  private retryNextBatch = false;

  constructor(private readonly deps: L1OperationSubmitterDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-submitter');
    this.dateProvider = deps.dateProvider ?? new DateProvider();
  }

  async runOnce(): Promise<L1OperationRunSummary> {
    const retry = this.retryNextBatch;
    this.retryNextBatch = false;
    return await enqueueL1Submission(this.deps.l1SubmissionBatcher, this.deps.l1TxUtils, {
      kind: L1SubmissionType.L1Operation,
      retry,
      submit: sender => this.runBatch(sender),
    });
  }

  private async runBatch(sender: L1SubmissionBatchSender): Promise<L1OperationRunSummary> {
    const summary = this.drainBackgroundSummary();
    const due = await this.deps.store.listPendingL1Operations({ dueAt: this.now() });
    if (due.length === 0) {
      return summary;
    }

    this.log.info('Processing due L1 operations', { event: 'l1_operation_poll', dueCount: due.length });
    for (const operation of due) {
      await this.processOperation(sender, operation, summary);
    }
    return summary;
  }

  private async processOperation(
    sender: L1SubmissionBatchSender,
    operation: PendingL1Operation,
    summary: L1OperationRunSummary,
  ): Promise<void> {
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
      // Estimate against `minPayout = 0`: the execution path is identical, and estimation cannot be raced into
      // a revert by a payout change between the quote and here. Raise it to cover the non-zero `minPayout` of the
      // sent transaction, so the `minPayout` below is the break-even of that exact transaction.
      const estimatedGas = await this.deps.l1TxUtils.estimateGas(this.deps.l1TxUtils.getSenderAddress().toString(), {
        to: this.deps.executor.toString(),
        data: this.executeCalldata(operation, 0n),
      });
      gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;
      const price = await this.deps.l1TxUtils.getGasPrice();
      gasPrice = { maxFeePerGas: price.maxFeePerGas, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
      if (!this.deps.allowUnprofitable) {
        // Break-even for the exact tx being sent, in DAI units (see the DAI-only assumption in the class doc).
        minPayout = await this.deps.priceOracle.weiToUSD(gasLimit * gasPrice.maxFeePerGas);
      }
    } catch (err) {
      this.log.warn('L1 operation gas/minPayout evaluation failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'evaluation_error',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary);
      return;
    }

    if (payout < minPayout) {
      this.log.info('L1 operation deferred by minimum payout', {
        event: 'l1_operation_deferred',
        cause: 'unprofitable',
        payout: payout.toString(),
        minPayout: minPayout.toString(),
        ...operationLogFields(operation),
      });
      await this.defer(operation, 'unprofitable', summary);
      return;
    }

    await this.broadcast(
      sender,
      operation,
      this.executeCalldata(operation, minPayout),
      payout,
      gasLimit,
      gasPrice,
      summary,
    );
  }

  private async broadcast(
    sender: L1SubmissionBatchSender,
    operation: PendingL1Operation,
    data: Hex,
    payout: bigint,
    gasLimit: bigint,
    gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    summary: L1OperationRunSummary,
  ): Promise<void> {
    let sent: SentL1Tx;
    try {
      sent = await sender.sendTransactionWithGasPrice(
        { to: this.deps.executor.toString(), data },
        { gasLimit },
        gasPrice,
      );
    } catch (err) {
      this.log.warn('L1 operation broadcast failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'broadcast_failed',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary);
      return;
    }
    const { txHash, state, settled } = sent;
    this.log.info('Submitted L1 operation', {
      event: 'l1_operation_submitted',
      txHash,
      nonce: state.nonce,
      payout: payout.toString(),
      gasLimit: gasLimit.toString(),
      ...operationLogFields(operation),
    });
    summary.submitted++;
    this.deps.telemetry?.l1OperationOutcome('submitted');

    const pendingMarker = Symbol('pending');
    let pending = false;
    try {
      pending = (await Promise.race([settled, Promise.resolve(pendingMarker)])) === pendingMarker;
    } catch {
      // An already rejected monitor is terminal and must be processed before this run returns.
    }
    const monitor = this.monitorBroadcast(sent, operation, pending ? this.backgroundSummary : summary);
    if (!pending) {
      await monitor;
    }
  }

  private async monitorBroadcast(
    sent: SentL1Tx,
    operation: PendingL1Operation,
    summary: L1OperationRunSummary,
  ): Promise<void> {
    const { txHash, state, settled } = sent;
    let receipt: TransactionReceipt;
    try {
      receipt = await settled;
    } catch (err) {
      // A dropped tx (private mempools drop reverting txs silently) or a monitor error: defer without charging
      // an attempt. If someone else executed the operation, the next quote reverts and the retry budget drops it.
      this.log.warn('L1 operation tx finished without success; will re-evaluate', {
        event: 'l1_operation_tx_failed',
        txHash,
        nonce: state.nonce,
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      // An expired tx died for free in the private relay, so no gas is spent to record here.
      this.deps.telemetry?.l1OperationOutcome('failed');
      this.retryNextBatch = true;
      await this.defer(operation, undefined, summary, { countDeferred: false });
      return;
    }
    if (receipt.status !== 'success') {
      // A mined revert cannot happen through a revert-protected relay; this is the dev/test path.
      this.log.warn('L1 operation tx reverted; will re-evaluate', {
        event: 'l1_operation_tx_failed',
        txHash,
        nonce: state.nonce,
        receiptStatus: receipt.status,
        ...operationLogFields(operation),
      });
      this.deps.telemetry?.gasSpentWei('l1_operation', receipt.gasUsed * receipt.effectiveGasPrice);
      this.deps.telemetry?.l1OperationOutcome('failed');
      await this.defer(operation, undefined, summary, { countDeferred: false });
      return;
    }

    await this.deps.store.setL1OperationStatus(operation.operationId, 'executed');
    summary.confirmed++;
    this.deps.telemetry?.l1OperationOutcome('confirmed');
    this.deps.telemetry?.gasSpentWei('l1_operation', receipt.gasUsed * receipt.effectiveGasPrice);
    this.log.info('L1 operation executed on L1', {
      event: 'l1_operation_executed',
      txHash,
      nonce: state.nonce,
      ...operationLogFields(operation),
    });
  }

  private drainBackgroundSummary(): L1OperationRunSummary {
    const summary = { ...this.backgroundSummary };
    this.backgroundSummary.confirmed = 0;
    this.backgroundSummary.submitted = 0;
    this.backgroundSummary.dropped = 0;
    this.backgroundSummary.deferred = 0;
    return summary;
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

  /** `eth_call` the exact execution with `minPayout = 0`: the return value is the payout the operation yields now. */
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
    summary.deferred++;
    // A terminal-failure retry (countDeferred: false) is already counted as 'failed'; only count genuine defers.
    if (opts.countDeferred !== false) {
      this.deps.telemetry?.l1OperationOutcome('deferred', reason ?? 'other');
    }
  }

  private now(): Date {
    return this.dateProvider.nowAsDate();
  }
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
