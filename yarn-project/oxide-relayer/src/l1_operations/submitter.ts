import type { EthAddress } from '@aztec/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { DateProvider } from '@aztec/foundation/timer';

import { OperationExecutorAbi } from '@oxide/l1-contracts';
import { L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import {
  type FeeValuesEIP1559,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  encodeFunctionData,
  erc20Abi,
  maxUint256,
} from 'viem';

import { CauseTransitions } from '../cause_transitions.js';
import type { L1OperationsSubmissionConfig } from '../cli/config.js';
import { type L1TxQueue, type SendL1Tx, type SentL1Tx, isAboveMaxFeePerGas } from '../l1/l1_tx_queue.js';
import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../l1/operation_executor.js';
import type { ChainlinkPriceOracle } from '../price_oracle/chainlink_price_oracle.js';
import type { RelayerDeferReason, RelayerTelemetry } from '../relayer_telemetry.js';
import type { PendingL1Operation, PendingL1OperationReason, StateStore } from '../state/types.js';
import type { L1OperationScreener } from './l1_operation_screener.js';
import type { WithdrawalCompletion } from './withdrawal_completion.js';

/**
 * Default percentage by which the fee ceiling (maxFeePerGas) is above the market fee. The headroom keeps the tx valid
 * if the base fee increases before inclusion. One block can increase the base fee by at most 12.5%.
 *
 * Against the fee ceiling we compute OperationExecutor's minPayout such that the relayer is break even. If minPayout
 * is not satisfied or maxFeePerGas is lower than inclusion-time gas price the tx is simply dropped and relayers will
 * retry this.
 */
export const DEFAULT_MAX_FEE_HEADROOM_PERCENT = 6.25;

/** The revert backoff doubles from `retryBackoffMs` on each revert, up to this value. */
const MAX_REVERT_BACKOFF_MS = 15 * 60_000;

/** Explicit gas for eth_simulateV1; Sepolia RPCs reject an omitted gas limit under validation. */
const MAX_SIMULATION_GAS = 15_000_000n;

export interface L1OperationSubmitterDeps {
  /** OperationExecutor deployment the relayer executes through. */
  executor: EthAddress;
  client: PublicClient;
  l1TxQueue: Pick<L1TxQueue, 'enqueue' | 'address' | 'maxFeePerGasCap'>;
  store: StateStore;
  priceOracle: ChainlinkPriceOracle;
  screener: L1OperationScreener;
  config: L1OperationsSubmissionConfig;
  withdrawalCompletion: WithdrawalCompletion;
  allowUnprofitable?: boolean;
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
  /** Deferrals whose cause differs from the one the operation was last deferred with. The cycle summary reads this. */
  deferredChanged: number;
  blocked: number;
}

/**
 * Polls due L1 operations, simulates each through the executor, and submits the profitable ones.
 *
 * `weiToUSD` returns 18-decimal USD, which is a payout amount because the syncer stores only operations that pay out
 * in the portal underlying, an 18-decimal USD stablecoin.
 */
export class L1OperationSubmitter {
  private readonly log: Logger;
  private readonly dateProvider: DateProvider;
  private readonly backgroundSummary: L1OperationRunSummary = {
    confirmed: 0,
    submitted: 0,
    dropped: 0,
    deferred: 0,
    deferredChanged: 0,
    blocked: 0,
  };
  /** The cause each operation was last deferred with, so a held cause logs once. */
  private readonly deferrals = new CauseTransitions();
  private retryNextBatch = false;
  private readonly maxFeeHeadroomBps: bigint;

  constructor(private readonly deps: L1OperationSubmitterDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-submitter');
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    const headroomPercent = deps.config.maxFeeHeadroomPercent ?? DEFAULT_MAX_FEE_HEADROOM_PERCENT;
    this.maxFeeHeadroomBps = BigInt(Math.round(headroomPercent * 100));
  }

  async runOnce(): Promise<L1OperationRunSummary> {
    const retry = this.retryNextBatch;
    this.retryNextBatch = false;
    return await this.deps.l1TxQueue.enqueue(send => this.runBatch(send), { retry });
  }

  private async runBatch(send: SendL1Tx): Promise<L1OperationRunSummary> {
    const summary = this.drainBackgroundSummary();
    const due = await this.deps.store.listPendingL1Operations({ dueAt: this.now() });
    if (due.length === 0) {
      return summary;
    }

    this.log.debug('Processing due L1 operations', { event: 'l1_operation_poll', dueCount: due.length });
    for (const operation of due) {
      await this.processOperation(send, operation, summary);
    }
    return summary;
  }

  private async processOperation(
    send: SendL1Tx,
    operation: PendingL1Operation,
    summary: L1OperationRunSummary,
  ): Promise<void> {
    let calldata: Hex;
    try {
      calldata = await this.resolveCalldata(operation);
    } catch (err) {
      this.log.warn('L1 operation calldata completion failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'completion_error',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, 'completion_error', summary, { cause: 'completion_error' });
      return;
    }

    let simulation: Awaited<ReturnType<L1OperationSubmitter['simulateExecution']>> | undefined;
    let feeValues: FeeValuesEIP1559;
    try {
      feeValues = await this.estimateFeeValues();
      if (!isAboveMaxFeePerGas(this.deps.l1TxQueue, feeValues.maxFeePerGas)) {
        simulation = await this.simulateExecution(operation, calldata, feeValues);
      }
    } catch (err) {
      // A transport or provider error, not a revert: no attempt is charged, the same as a failed gas estimate.
      this.log.warn('L1 operation simulation failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'evaluation_error',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary, { cause: 'evaluation_error' });
      return;
    }
    if (simulation === undefined) {
      const changed = await this.defer(operation, undefined, summary, {
        cause: 'gas_price_above_max',
        deferReason: 'gas_price_above_max',
      });
      const write = changed ? this.log.info : this.log.debug;
      write.call(this.log, 'L1 operation deferred by the max fee per gas', {
        event: 'l1_operation_deferred',
        cause: 'gas_price_above_max',
        maxFeePerGas: feeValues.maxFeePerGas.toString(),
        maxFeePerGasCap: this.deps.l1TxQueue.maxFeePerGasCap?.toString(),
        ...operationLogFields(operation),
      });
      return;
    }
    if (simulation.status === 'failure') {
      await this.handleSimulationFailure(operation, simulation.error, summary);
      return;
    }
    const { result: payout, logs = [], blockNumber } = simulation;

    let listed: EthAddress[];
    try {
      listed = await this.deps.screener.screen(operation, logs);
    } catch (err) {
      this.log.warn('L1 operation screening failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'screening_error',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, 'screening_error', summary, { cause: 'screening_error' });
      return;
    }
    if (listed.length > 0) {
      await this.block(operation, listed, summary);
      return;
    }

    let gasLimit: bigint;
    let minPayout: bigint;
    try {
      // Require the quoted payout so an inner failure cannot produce a cheaper estimate.
      const from = this.deps.l1TxQueue.address;
      const estimatedGas = await this.deps.client.estimateGas({
        // We run the estimation here at the same block as the simulation. Not strictly necessary but anyway seems
        // reasonable to have these 2 rpc calls pinned.
        blockNumber,
        account: from,
        to: this.deps.executor.toString(),
        data: this.executeCalldata(operation, calldata, payout),
        maxFeePerGas: feeValues.maxFeePerGas,
        maxPriorityFeePerGas: feeValues.maxPriorityFeePerGas,
        stateOverride: [{ address: from, balance: maxUint256 }],
      });
      // The submitted minimum can have more non-zero bytes than the quoted payout.
      gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;
      if (this.deps.allowUnprofitable) {
        minPayout = 0n;
      } else {
        // The floor is the gas used after refunds at the fee ceiling the tx carries (see DEFAULT_MAX_FEE_HEADROOM_PERCENT).
        // The quoted payout is the minimum payout, so an inner failure cannot produce a cheaper run.
        const gasSimulation = await this.simulateExecution(operation, calldata, feeValues, payout);
        if (gasSimulation.status === 'failure') {
          throw new Error(`gas simulation failed: ${errMessage(gasSimulation.error)}`);
        }
        const gasUsed = gasSimulation.gasUsed;
        minPayout = await this.deps.priceOracle.weiToUSD(
          (gasUsed + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS) * feeValues.maxFeePerGas,
        );
      }
    } catch (err) {
      this.log.warn('L1 operation gas/minPayout evaluation failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'evaluation_error',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary, { cause: 'evaluation_error' });
      return;
    }

    if (payout < minPayout) {
      const changed = await this.defer(operation, 'unprofitable', summary, { cause: 'unprofitable' });
      const write = changed ? this.log.info : this.log.debug;
      write.call(this.log, 'L1 operation deferred by minimum payout', {
        event: 'l1_operation_deferred',
        cause: 'unprofitable',
        payout: payout.toString(),
        minPayout: minPayout.toString(),
        ...operationLogFields(operation),
      });
      return;
    }

    await this.broadcast(
      send,
      operation,
      this.executeCalldata(operation, calldata, minPayout),
      payout,
      gasLimit,
      feeValues,
      summary,
    );
  }

  /** Settles the operation with the terminal status `blocked`; `listed` is why. */
  private async block(
    operation: PendingL1Operation,
    listed: EthAddress[],
    summary: L1OperationRunSummary,
  ): Promise<void> {
    await this.deps.store.setL1OperationStatus(operation.operationId, 'blocked');
    this.deferrals.forget(operation.operationId);
    summary.blocked++;
    this.deps.telemetry?.l1OperationOutcome('blocked');
    this.log.warn('L1 operation blocked by sanctions screening', {
      event: 'l1_operation_blocked',
      listed: listed.map(address => address.toString().toLowerCase()),
      ...operationLogFields(operation),
    });
  }

  private async broadcast(
    send: SendL1Tx,
    operation: PendingL1Operation,
    data: Hex,
    payout: bigint,
    gasLimit: bigint,
    feeValues: FeeValuesEIP1559,
    summary: L1OperationRunSummary,
  ): Promise<void> {
    let sent: SentL1Tx;
    try {
      sent = await send({ to: this.deps.executor.toString(), data, gas: gasLimit, ...feeValues });
    } catch (err) {
      this.log.warn('L1 operation broadcast failed; deferring', {
        event: 'l1_operation_deferred',
        cause: 'broadcast_failed',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      await this.defer(operation, undefined, summary, {
        cause: 'broadcast_failed',
        deferReason: 'broadcast_failed',
      });
      return;
    }
    const { txHash, nonce, settled } = sent;
    this.log.info('Submitted L1 operation', {
      event: 'l1_operation_submitted',
      txHash,
      nonce,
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
    const { txHash, nonce, settled } = sent;
    let receipt: TransactionReceipt;
    try {
      receipt = await settled;
    } catch (err) {
      // A dropped tx (private mempools drop reverting txs silently) or a monitor error: defer without charging
      // an attempt. If someone else executed the operation, the next simulation reverts
      this.log.warn('L1 operation tx finished without success; will re-evaluate', {
        event: 'l1_operation_tx_failed',
        txHash,
        nonce,
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      // No receipt, so there is no gas to record here.
      this.deps.telemetry?.l1OperationOutcome('failed');
      this.retryNextBatch = true;
      await this.defer(operation, undefined, summary, { cause: 'tx_unsuccessful', countDeferred: false });
      return;
    }
    if (receipt.status !== 'success') {
      // A revert-protected relay drops a reverting tx; a public mempool (Sepolia, dev) mines it and charges the gas.
      this.log.warn('L1 operation tx reverted; will re-evaluate', {
        event: 'l1_operation_tx_failed',
        txHash,
        nonce,
        receiptStatus: receipt.status,
        ...operationLogFields(operation),
      });
      this.deps.telemetry?.gasSpentWei('l1_operation', receipt.gasUsed * receipt.effectiveGasPrice);
      this.deps.telemetry?.l1OperationOutcome('failed');
      await this.defer(operation, undefined, summary, { cause: 'tx_reverted', countDeferred: false });
      return;
    }

    await this.deps.store.setL1OperationStatus(operation.operationId, 'executed');
    this.deferrals.forget(operation.operationId);
    summary.confirmed++;
    this.deps.telemetry?.l1OperationOutcome('confirmed');
    this.deps.telemetry?.gasSpentWei('l1_operation', receipt.gasUsed * receipt.effectiveGasPrice);
    this.log.info('L1 operation executed on L1', {
      event: 'l1_operation_executed',
      txHash,
      nonce,
      ...operationLogFields(operation),
    });
  }

  private drainBackgroundSummary(): L1OperationRunSummary {
    const summary = { ...this.backgroundSummary };
    this.backgroundSummary.confirmed = 0;
    this.backgroundSummary.submitted = 0;
    this.backgroundSummary.dropped = 0;
    this.backgroundSummary.deferred = 0;
    this.backgroundSummary.deferredChanged = 0;
    this.backgroundSummary.blocked = 0;
    return summary;
  }

  /**
   * A reverting simulation can succeed later, for example once the portal refills its global deposit limit. It can
   * also mean that someone else executed the operation, or that it was never valid. A `Balance` operation whose
   * recipient no longer holds the token is dropped, because the funds it waited for are gone. Otherwise the backoff
   * doubles on each revert up to `MAX_REVERT_BACKOFF_MS`, and the max pending age drops the operation.
   */
  private async handleSimulationFailure(
    operation: PendingL1Operation,
    err: unknown,
    summary: L1OperationRunSummary,
  ): Promise<void> {
    if (await this.isBalanceConditionCleared(operation)) {
      await this.drop(operation, summary, 'L1 operation dropped because its balance condition no longer holds', {
        cause: 'condition_cleared',
        token: operation.condition.token.toString().toLowerCase(),
        recipient: operation.condition.recipient.toString().toLowerCase(),
        error: errMessage(err),
      });
      return;
    }
    const attempts = operation.attempts + 1;
    const backoffMs = Math.min(this.deps.config.retryBackoffMs * 2 ** (attempts - 1), MAX_REVERT_BACKOFF_MS);
    this.log.info('L1 operation simulation reverted; deferring', {
      event: 'l1_operation_deferred',
      cause: 'simulation_reverted',
      attempts,
      backoffMs,
      error: errMessage(err),
      ...operationLogFields(operation),
    });
    await this.defer(operation, 'simulation_reverted', summary, {
      cause: 'simulation_reverted',
      incrementAttempts: true,
      backoffMs,
    });
  }

  private async isBalanceConditionCleared(operation: PendingL1Operation): Promise<boolean> {
    if (operation.condition.kind !== L1OperationConditionKind.Balance) {
      return false;
    }
    try {
      const balance = await this.deps.client.readContract({
        address: operation.condition.token.toString(),
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [operation.condition.recipient.toString()],
      });
      return balance === 0n;
    } catch (err) {
      // A failed read returns false, so the operation keeps its revert backoff.
      this.log.warn('L1 operation balance condition read failed', {
        event: 'l1_operation_condition_read_failed',
        error: errMessage(err),
        ...operationLogFields(operation),
      });
      return false;
    }
  }

  /**
   * The market fee, which is the latest base fee plus the `eth_maxPriorityFeePerGas` tip, with the max fee headroom on
   * top. The tip is signed as it is.
   */
  private async estimateFeeValues(): Promise<FeeValuesEIP1559> {
    const [latestBlock, maxPriorityFeePerGas] = await Promise.all([
      this.deps.client.getBlock({ blockTag: 'latest' }),
      this.deps.client.estimateMaxPriorityFeePerGas(),
    ]);
    const marketFee = (latestBlock.baseFeePerGas ?? 0n) + maxPriorityFeePerGas;
    return { maxFeePerGas: (marketFee * (10_000n + this.maxFeeHeadroomBps)) / 10_000n, maxPriorityFeePerGas };
  }

  /**
   * Simulates the payout, transfer logs, and gas used with the submission fee settings.
   */
  private async simulateExecution(
    operation: PendingL1Operation,
    calldata: Hex,
    feeValues: FeeValuesEIP1559,
    minPayout = 0n,
  ) {
    const from = this.deps.l1TxQueue.address;
    const latestBlock = await this.deps.client.getBlock({ blockTag: 'latest' });
    const gas = latestBlock.gasLimit < MAX_SIMULATION_GAS ? latestBlock.gasLimit : MAX_SIMULATION_GAS;
    const [block] = await this.deps.client.simulateBlocks({
      blockNumber: latestBlock.number,
      blocks: [
        {
          // Keep the base fee consistent with gas estimation.
          blockOverrides: { baseFeePerGas: latestBlock.baseFeePerGas ?? 0n },
          stateOverrides: [{ address: from, balance: maxUint256 }],
          calls: [
            {
              to: this.deps.executor.toString(),
              abi: OperationExecutorAbi,
              functionName: 'execute',
              args: [operation.target.toString(), calldata, operation.payoutToken.toString(), minPayout],
              from,
              gas,
              ...feeValues,
            },
          ],
        },
      ],
      traceTransfers: true,
      // Without validation, eth_simulateV1 sets BASEFEE to zero, which changes the subsidy payout.
      validation: true,
    });
    const [call] = block.calls;
    return { ...call, blockNumber: latestBlock.number };
  }

  private executeCalldata(operation: PendingL1Operation, calldata: Hex, minPayout: bigint): Hex {
    return encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [operation.target.toString(), calldata, operation.payoutToken.toString(), minPayout],
    });
  }

  /**
   * A `MessageInOutbox` broadcast carries `OxidePortal.withdraw` with zeroed arguments; every other condition
   * broadcasts calldata that is already complete. Rebuilt on every attempt, never persisted.
   */
  private async resolveCalldata(operation: PendingL1Operation): Promise<Hex> {
    if (operation.condition.kind !== L1OperationConditionKind.MessageInOutbox) {
      return `0x${operation.calldata.toString('hex')}`;
    }
    return await this.deps.withdrawalCompletion.resolveCalldata(operation);
  }

  /** Records the deferral and returns whether its cause is new for this operation. */
  private async defer(
    operation: PendingL1Operation,
    reason: PendingL1OperationReason | undefined,
    summary: L1OperationRunSummary,
    opts: {
      cause: string;
      countDeferred?: boolean;
      incrementAttempts?: boolean;
      deferReason?: RelayerDeferReason;
      backoffMs?: number;
    },
  ): Promise<boolean> {
    const now = this.now();
    if (this.isStale(operation, now)) {
      await this.drop(operation, summary, 'L1 operation dropped after exceeding the max pending age', {
        cause: opts.cause,
        attempts: operation.attempts,
        createdAt: operation.createdAt.toISOString(),
      });
      return false;
    }
    const updated = await this.deps.store.updatePendingL1OperationRetry(operation.operationId, {
      lastCheckedAt: now,
      nextCheckAt: new Date(now.getTime() + (opts.backoffMs ?? this.deps.config.retryBackoffMs)),
      lastReason: reason,
      incrementAttempts: opts.incrementAttempts,
    });
    // The operation reached a terminal status while this one ran. Nothing was deferred, so nothing is counted.
    if (!updated) {
      this.deferrals.forget(operation.operationId);
      return false;
    }
    summary.deferred++;
    // A terminal-failure retry (countDeferred: false) is already counted as 'failed'; only count genuine defers.
    if (opts.countDeferred !== false) {
      this.deps.telemetry?.l1OperationOutcome('deferred', opts.deferReason ?? reason ?? 'other');
    }
    const changed = this.deferrals.changed(operation.operationId, opts.cause);
    if (changed) {
      summary.deferredChanged++;
    }
    return changed;
  }

  /**
   * The age counts from when the operation was recorded, so it includes time spent `waiting` for its condition. Only
   * a deferral checks it: an operation that executes on its first pending check is never dropped for its age.
   */
  private isStale(operation: PendingL1Operation, now: Date): boolean {
    return now.getTime() - operation.createdAt.getTime() >= this.deps.config.maxPendingAgeMs;
  }

  private async drop(
    operation: PendingL1Operation,
    summary: L1OperationRunSummary,
    message: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.store.setL1OperationStatus(operation.operationId, 'dropped');
    this.deferrals.forget(operation.operationId);
    summary.dropped++;
    this.deps.telemetry?.l1OperationOutcome('dropped');
    this.log.warn(message, { event: 'l1_operation_dropped', ...fields, ...operationLogFields(operation) });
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
