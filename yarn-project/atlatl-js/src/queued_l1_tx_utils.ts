import {
  type GasPrice,
  type IL1TxStore,
  type L1BlobInputs,
  type L1TxConfig,
  type L1TxRequest,
  type L1TxState,
  L1TxUtils,
  type L1TxUtilsConfig,
  TerminalTxUtilsState,
  TxUtilsState,
  resolveSignerSource,
} from '@aztec/ethereum/l1-tx-utils';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { TimeoutError } from '@aztec/foundation/error';

import type { Hex, TransactionReceipt } from 'viem';

/**
 * A broadcast transaction. `settled` is the queue's monitor loop for the tx: the receipt when it mines, a
 * `TimeoutError` rejection when it expires. Safe to ignore — the queue pre-handles the rejection.
 */
export interface SentL1Tx {
  txHash: Hex;
  state: L1TxState;
  settled: Promise<TransactionReceipt>;
}

/**
 * L1TxUtils for a signer shared by concurrent senders, submitting through a revert-protected private relay
 * (e.g. Flashbots Protect) where dropped transactions are the normal outcome of an expected revert.
 *
 * Contract:
 * - Sends are serialized; `sendTransaction*` resolves at broadcast, but the queue advances only when the sent tx
 *   is terminal (mined or expired). With at most one tx in flight, a drop frees its nonce for the next send
 *   instead of stranding a gap that blocks every queued tx behind it.
 * - A send can pin an exact gas price instead of taking the network estimate.
 * - Monitoring is intrinsic, not caller-initiated: every send returns `settled` for the loop the queue already
 *   runs (memoized per state, shared with startup rehydration).
 * - Cancellations are never sent (see `attemptTxCancellation`): they always cost gas, while through a
 *   revert-protected relay an expired tx already died for free.
 *
 * Liveness invariant: queue progress requires a finite expiry — `txTimeoutMs > 0` (or a per-tx `txTimeoutAt`).
 */
export class QueuedL1TxUtils extends L1TxUtils {
  private sendQueue: Promise<unknown> = Promise.resolve();
  private gasPriceOverride: GasPrice | undefined;
  /** In-flight monitor loop per state, keyed by object identity so every consumer joins the same loop. */
  private readonly monitors = new Map<L1TxState, Promise<TransactionReceipt>>();

  override getGasPrice(
    gasConfigOverrides?: L1TxUtilsConfig,
    isBlobTx: boolean = false,
    attempt: number = 0,
    previousGasPrice?: GasPrice,
  ): Promise<GasPrice> {
    // The override serves only the initial send of the queued `sendTransactionWithGasPrice` call; a repricing
    // call (attempt > 0, or with a previous price) must see the real market price or the node would reject the
    // replacement as underpriced. Defense-in-depth: the queue advances only on terminal states, so no monitor
    // loop runs while a pinned send is in flight.
    if (this.gasPriceOverride && attempt === 0 && previousGasPrice === undefined) {
      return Promise.resolve(this.gasPriceOverride);
    }
    return super.getGasPrice(gasConfigOverrides, isBlobTx, attempt, previousGasPrice);
  }

  override sendTransaction(
    request: L1TxRequest,
    gasConfigOverrides?: L1TxConfig,
    blobInputs?: L1BlobInputs,
    stateChange?: TxUtilsState,
  ): Promise<SentL1Tx> {
    return this.enqueueSend(() => super.sendTransaction(request, gasConfigOverrides, blobInputs, stateChange));
  }

  sendTransactionWithGasPrice(
    request: L1TxRequest,
    gasConfigOverrides: L1TxConfig | undefined,
    gasPrice: GasPrice,
  ): Promise<SentL1Tx> {
    return this.enqueueSend(async () => {
      this.gasPriceOverride = gasPrice;
      try {
        return await super.sendTransaction(request, gasConfigOverrides);
      } finally {
        this.gasPriceOverride = undefined;
      }
    });
  }

  /**
   * Memoizes the base monitor loop per state: the queue, `settled` consumers, and `loadStateAndResumeMonitoring`
   * all join a single loop (the base class has no guard against two concurrent loops on one state). An already
   * terminal state settles immediately with the live loop's contract, which covers late joins.
   */
  protected override monitorTransaction(state: L1TxState): Promise<TransactionReceipt> {
    const existing = this.monitors.get(state);
    if (existing) {
      return existing;
    }
    if (TerminalTxUtilsState.includes(state.status)) {
      return state.status === TxUtilsState.MINED && state.receipt
        ? Promise.resolve(state.receipt)
        : Promise.reject(new TimeoutError(`L1 transaction with nonce ${state.nonce} expired without a receipt`));
    }
    const monitor = super.monitorTransaction(state);
    this.monitors.set(state, monitor);
    // The finally-derived promise re-rejects when the monitor rejects, so it needs its own catch.
    monitor.finally(() => this.monitors.delete(state)).catch(() => undefined);
    return monitor;
  }

  /**
   * Never sends a cancellation. Per-tx `txConfigOverrides` can re-enable `cancelTxOnTimeout` past the instance
   * config, so this override is the guarantee. The base timeout path delegates the NOT_MINED transition to the
   * cancellation flow, so it must happen here. A legacy CANCELLED state rehydrated from the store is only watched
   * (the monitor loop re-broadcasts nothing while `maxSpeedUpAttempts` is 0).
   */
  protected override async attemptTxCancellation(state: L1TxState): Promise<void> {
    this.logger.warn(`Not cancelling timed out L1 transaction with nonce ${state.nonce}: cancellations are disabled`, {
      nonce: state.nonce,
      txHashes: state.txHashes,
    });
    await this.updateState(state, TxUtilsState.NOT_MINED);
  }

  /**
   * Rehydrated in-flight txs also hold the queue: the first fresh send after a restart waits for them to settle
   * and reuses a freed nonce instead of stacking behind a stale one. `monitorTransaction` here joins the
   * (memoized) loops the base class already started via virtual dispatch.
   */
  public override async loadStateAndResumeMonitoring(): Promise<void> {
    await super.loadStateAndResumeMonitoring();
    const pending = this.txs
      .filter(state => !TerminalTxUtilsState.includes(state.status))
      .map(state => this.monitorTransaction(state));
    if (pending.length > 0) {
      this.sendQueue = this.sendQueue.then(() => Promise.allSettled(pending)).then(() => undefined);
    }
  }

  private enqueueSend(fn: () => Promise<{ txHash: Hex; state: L1TxState }>): Promise<SentL1Tx> {
    const run = this.sendQueue.then(fn, fn);
    // Advance only when the sent tx is terminal. Monitoring starts here, so a tx is watched to completion even
    // when no caller awaits `settled`. The trailing catch swallows send and monitor rejections alike (expiry is
    // the normal drop outcome) and keeps the memoized monitor promise from going unhandled.
    this.sendQueue = run.then(({ state }) => this.monitorTransaction(state)).catch(() => undefined);
    // Registered after the queue tail's continuation, so `settled` joins the loop the queue already started.
    // The no-op catch runs on a derived branch: it keeps an ignored `settled` from becoming an unhandled
    // rejection (a terminal short-circuit returns a fresh rejection) without consuming what callers await.
    return run.then(({ txHash, state }) => {
      const settled = this.monitorTransaction(state);
      settled.catch(() => undefined);
      return { txHash, state, settled };
    });
  }
}

export function createQueuedL1TxUtils(
  wallet: ExtendedViemWalletClient,
  store?: IL1TxStore,
  config?: Partial<L1TxUtilsConfig>,
): QueuedL1TxUtils {
  const { client, address, signingCallback } = resolveSignerSource(wallet);
  // This class never sends cancellations; force the config off regardless of what the caller supplies.
  const mergedConfig = { ...config, cancelTxOnTimeout: false };
  return new QueuedL1TxUtils(client, address, signingCallback, undefined, undefined, mergedConfig, false, store);
}
