import {
  type GasPrice,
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
 * - Monitoring is intrinsic, not caller-initiated: every send starts the one monitor loop for its tx and returns
 *   it as `settled`. Do not use `sendAndMonitorTransaction`: it would start a second loop on the same tx.
 * - Cancellations are never sent (see `attemptTxCancellation`): they always cost gas, while through a
 *   revert-protected relay an expired tx already died for free.
 * - On restarts we don't care ahout pending txs because the utils handle tx drops due to nonce collisions.
 *
 * Liveness invariant: queue progress requires a finite expiry — `txTimeoutMs > 0` (or a per-tx `txTimeoutAt`).
 *
 * TODO(benesjan): Investigate whether it make sense to still extende L1TxUtils with the flashbots refactor. Feels like
 * just viem should be enough now that we don't need gas bumping and cancellations and permanent store.
 */
export class QueuedL1TxUtils extends L1TxUtils {
  private sendQueue: Promise<unknown> = Promise.resolve();
  private gasPriceOverride: GasPrice | undefined;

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
   * Never sends a cancellation. Per-tx `txConfigOverrides` can re-enable `cancelTxOnTimeout` past the instance
   * config, so this override is the guarantee. The base timeout path delegates the NOT_MINED transition to the
   * cancellation flow, so it must happen here.
   */
  protected override async attemptTxCancellation(state: L1TxState): Promise<void> {
    this.logger.warn(`Not cancelling timed out L1 transaction with nonce ${state.nonce}: cancellations are disabled`, {
      nonce: state.nonce,
      txHashes: state.txHashes,
    });
    await this.updateState(state, TxUtilsState.NOT_MINED);
  }

  private enqueueSend(fn: () => Promise<{ txHash: Hex; state: L1TxState }>): Promise<SentL1Tx> {
    const sent = this.sendQueue.then(fn, fn).then(({ txHash, state }) => {
      // The one monitor loop for the sent tx, shared by the queue and the caller's `settled`; the tx is watched
      // to completion even when no caller awaits `settled`. The no-op catch runs on a derived branch: it keeps
      // an ignored `settled` from becoming an unhandled rejection (expiry is the normal drop outcome) without
      // consuming what callers await.
      const settled = this.monitorTransaction(state);
      settled.catch(() => undefined);
      return { txHash, state, settled };
    });
    // Advance only when the sent tx is terminal; the catch swallows send and monitor rejections alike.
    this.sendQueue = sent.then(({ settled }) => settled).catch(() => undefined);
    return sent;
  }
}

export function createQueuedL1TxUtils(
  wallet: ExtendedViemWalletClient,
  config?: Partial<L1TxUtilsConfig>,
): QueuedL1TxUtils {
  const { client, address, signingCallback } = resolveSignerSource(wallet);
  // This class never sends cancellations; force the config off regardless of what the caller supplies.
  const mergedConfig = { ...config, cancelTxOnTimeout: false };
  return new QueuedL1TxUtils(client, address, signingCallback, undefined, undefined, mergedConfig, false);
}
