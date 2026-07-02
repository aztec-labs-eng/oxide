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

import type { RunConfig } from './cli/config.js';

/** no retries, bumps or cancel txs */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  cancelTxOnTimeout: false,
  priorityFeeRetryBumpPercentage: 0,
  stallTimeMs: 0,
};

export function deriveRelayerL1TxUtilsConfig(config: RunConfig): Partial<L1TxUtilsConfig> {
  const out: Partial<L1TxUtilsConfig> = {
    ...RELAYER_V1_L1_TX_UTILS_CONFIG,
    gasLimitBufferPercentage: Math.max(0, Math.round((config.depositSubmission.gasSafetyMultiplier - 1) * 100)),
  };
  if (config.depositSubmission.maxFeePerGas !== undefined) {
    // Divide in floating point: bigint division would floor to whole gwei, and a sub-gwei cap
    // truncated to 0 disables the L1TxUtils clamp entirely.
    out.maxGwei = Number(config.depositSubmission.maxFeePerGas) / 1e9;
  }
  return out;
}

/**
 * L1TxUtils wrapper that exposes the protected monitorTransaction.
 */
export class RelayerL1TxUtils extends L1TxUtils {
  private sendQueue: Promise<unknown> = Promise.resolve();
  private gasPriceOverride: GasPrice | undefined;

  override getGasPrice(
    gasConfigOverrides?: L1TxUtilsConfig,
    isBlobTx: boolean = false,
    attempt: number = 0,
    previousGasPrice?: GasPrice,
  ): Promise<GasPrice> {
    if (this.gasPriceOverride) {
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

  private enqueueSend<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sendQueue.then(fn, fn);
    this.sendQueue = run.catch(() => undefined);
    return run;
  }
}

export function createRelayerL1TxUtils(
  wallet: ExtendedViemWalletClient,
  store?: IL1TxStore,
  config?: Partial<L1TxUtilsConfig>,
): RelayerL1TxUtils {
  const { client, address, signingCallback } = resolveSignerSource(wallet);
  return new RelayerL1TxUtils(client, address, signingCallback, undefined, undefined, config, false, store);
}
