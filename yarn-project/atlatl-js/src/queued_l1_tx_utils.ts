import {
  type GasPrice,
  type IL1TxStore,
  type L1BlobInputs,
  type L1TxConfig,
  type L1TxRequest,
  type L1TxState,
  L1TxUtils,
  type L1TxUtilsConfig,
  TxUtilsState,
  resolveSignerSource,
} from '@aztec/ethereum/l1-tx-utils';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

import type { Hex, TransactionReceipt } from 'viem';

/** Extra headroom the startup barrier waits beyond the tx timeout for rehydrated monitors to reach a terminal
 *  state. */
const STARTUP_BARRIER_HEADROOM_MS = 60_000;

export interface QueuedL1TxUtilsOptions {
  /**
   * Hold each queued send until the previous send's tx reaches a terminal state (mined, or dropped after the
   * monitor timeout), not just until its raw broadcast. Required when sends go to a private submission RPC
   * (e.g. Flashbots Protect): a privately-pending tx is invisible to `getTransactionCount('pending')`, so an
   * unserialized second send could reuse its nonce. The caller's send promise still resolves right after the
   * raw send, so tx links persist promptly.
   */
  serializeOnInclusion?: boolean;
}

/**
 * L1TxUtils for a signer shared by concurrent senders: sends are serialized so nonces never collide, a send can pin
 * an exact gas price instead of taking the network estimate, and monitoring of an in-flight tx is exposed.
 */
export class QueuedL1TxUtils extends L1TxUtils {
  private sendQueue: Promise<unknown> = Promise.resolve();
  private gasPriceOverride: GasPrice | undefined;
  /** In-flight monitors keyed by `L1TxState.id`, so concurrent `monitor` calls share one loop. */
  private readonly monitors = new Map<number, Promise<TransactionReceipt>>();
  /** See {@link QueuedL1TxUtilsOptions.serializeOnInclusion}. Set once at construction via the factory. */
  serializeOnInclusion = false;

  override getGasPrice(
    gasConfigOverrides?: L1TxUtilsConfig,
    isBlobTx: boolean = false,
    attempt: number = 0,
    previousGasPrice?: GasPrice,
  ): Promise<GasPrice> {
    // The override serves only the initial send of the queued `sendTransactionWithGasPrice` call.
    // Cancellations are handled in the background and must get a real market price,
    // so a cancellation priced off another tx's pin would be rejected by the node as an underpriced replacement.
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
  ): Promise<{ txHash: Hex; state: L1TxState }> {
    return this.enqueueSend(() => super.sendTransaction(request, gasConfigOverrides, blobInputs, stateChange));
  }

  sendTransactionWithGasPrice(
    request: L1TxRequest,
    gasConfigOverrides: L1TxConfig | undefined,
    gasPrice: GasPrice,
    blobInputs?: L1BlobInputs,
    stateChange?: TxUtilsState,
  ): Promise<{ txHash: Hex; state: L1TxState }> {
    return this.enqueueSend(async () => {
      this.gasPriceOverride = gasPrice;
      try {
        return await super.sendTransaction(request, gasConfigOverrides, blobInputs, stateChange);
      } finally {
        this.gasPriceOverride = undefined;
      }
    });
  }

  /**
   * Monitor `state` to a terminal status. Idempotent per `state.id`: concurrent calls (a submitter's
   * fire-and-forget monitor, the queue's inclusion barrier, `sendAndMonitorTransaction`) share one loop.
   */
  monitor(state: L1TxState): Promise<TransactionReceipt> {
    return this.monitorTransaction(state);
  }

  protected override monitorTransaction(state: L1TxState): Promise<TransactionReceipt> {
    if (state.id === undefined) {
      // A state that was never persisted has no stable key; monitor it directly.
      return super.monitorTransaction(state);
    }
    const existing = this.monitors.get(state.id);
    if (existing) {
      return existing;
    }
    const monitoring = super.monitorTransaction(state);
    this.monitors.set(state.id, monitoring);
    // Evict on settle so the map only holds in-flight monitors; a re-monitor of a terminal state is cheap.
    void monitoring.catch(() => undefined).finally(() => this.monitors.delete(state.id));
    return monitoring;
  }

  /**
   * Rehydrate persisted tx states and resume their monitors. With {@link serializeOnInclusion}, also install a
   * startup barrier: `lastSentNonce` is not rehydrated across restarts and a privately-pending tx is invisible
   * to the pending nonce, so the first fresh send must wait until every rehydrated state is terminal.
   */
  override async loadStateAndResumeMonitoring(): Promise<void> {
    await super.loadStateAndResumeMonitoring();
    if (!this.serializeOnInclusion) {
      return;
    }
    const timeoutSeconds = (this.config.txTimeoutMs + STARTUP_BARRIER_HEADROOM_MS) / 1000;
    const previous = this.sendQueue;
    this.sendQueue = previous.then(
      () => this.waitMonitoringStopped(timeoutSeconds),
      () => this.waitMonitoringStopped(timeoutSeconds),
    );
  }

  /** Sends at a pinned gas price, then monitors to completion. */
  async sendAndMonitorTransactionWithGasPrice(
    request: L1TxRequest,
    gasConfigOverrides: L1TxConfig | undefined,
    gasPrice: GasPrice,
    blobInputs?: L1BlobInputs,
  ): Promise<{ receipt: TransactionReceipt; state: L1TxState }> {
    const { state } = await this.sendTransactionWithGasPrice(request, gasConfigOverrides, gasPrice, blobInputs);
    const receipt = await this.monitor(state);
    return { receipt, state };
  }

  private enqueueSend(
    fn: () => Promise<{ txHash: Hex; state: L1TxState }>,
  ): Promise<{ txHash: Hex; state: L1TxState }> {
    const run = this.sendQueue.then(fn, fn);
    // With serializeOnInclusion the queue tail waits for the tx to reach a terminal state (the caller's
    // promise still resolves after the raw send); a dropped or timed-out tx unblocks the queue through the
    // catch. Without it the tail only waits for the raw send, as before.
    const tail = this.serializeOnInclusion ? run.then(({ state }) => this.monitor(state)) : run;
    this.sendQueue = tail.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function createQueuedL1TxUtils(
  wallet: ExtendedViemWalletClient,
  store?: IL1TxStore,
  config?: Partial<L1TxUtilsConfig>,
  opts?: QueuedL1TxUtilsOptions,
): QueuedL1TxUtils {
  const { client, address, signingCallback } = resolveSignerSource(wallet);
  const utils = new QueuedL1TxUtils(client, address, signingCallback, undefined, undefined, config, false, store);
  utils.serializeOnInclusion = opts?.serializeOnInclusion ?? false;
  return utils;
}
