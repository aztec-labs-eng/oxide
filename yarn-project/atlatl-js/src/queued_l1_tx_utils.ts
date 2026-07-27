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

/**
 * L1TxUtils for a signer shared by concurrent senders: sends are serialized so nonces never collide, a send can pin
 * an exact gas price instead of taking the network estimate, and monitoring of an in-flight tx is exposed.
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

  monitor(state: L1TxState): Promise<TransactionReceipt> {
    return this.monitorTransaction(state);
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

  private enqueueSend<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sendQueue.then(fn, fn);
    this.sendQueue = run.catch(() => undefined);
    return run;
  }
}

export function createQueuedL1TxUtils(
  wallet: ExtendedViemWalletClient,
  store?: IL1TxStore,
  config?: Partial<L1TxUtilsConfig>,
): QueuedL1TxUtils {
  const { client, address, signingCallback } = resolveSignerSource(wallet);
  return new QueuedL1TxUtils(client, address, signingCallback, undefined, undefined, config, false, store);
}
