import {
  type IL1TxStore,
  type L1TxState,
  L1TxUtils,
  type L1TxUtilsConfig,
  resolveSignerSource,
} from '@aztec/ethereum/l1-tx-utils';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

import type { TransactionReceipt } from 'viem';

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
    out.maxGwei = Number(config.depositSubmission.maxFeePerGas / 1_000_000_000n);
  }
  return out;
}

/**
 * L1TxUtils wrapper that exposes the protected monitorTransaction.
 */
export class RelayerL1TxUtils extends L1TxUtils {
  monitor(state: L1TxState): Promise<TransactionReceipt> {
    return this.monitorTransaction(state);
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
