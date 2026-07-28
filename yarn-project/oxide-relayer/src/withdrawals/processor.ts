import type { AztecNode } from '@aztec/aztec.js/node';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';

import type { RunConfig } from '../cli/config.js';
import type { EnvRegistryPublicConfig } from '../config/env_registry.js';
import { createPriceOracle } from '../price_oracle.js';
import type { StateStore } from '../state/types.js';

export interface WithdrawalRuntime {
  stop(): Promise<void>;
}

/** Start the Atlatl withdrawal processor for the configured portal and enclave. */
export async function startWithdrawals(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  l1TxUtils: L1TxUtils,
  node: AztecNode,
): Promise<WithdrawalRuntime> {
  const enclaveUrl = publicConfig.enclaveUrl;
  if (!enclaveUrl) {
    throw new Error('withdrawals mode requires enclaveUrl in the env registry public config.');
  }

  const subsidyManager = config.withdrawalSubsidyManager;
  if (!subsidyManager) {
    throw new Error('--withdrawal-subsidy-manager is required when the withdrawals mode submits L1 transactions.');
  }

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = await RemoteTeeSigner.connect(enclaveUrl, portalContract);
  const priceOracle = createPriceOracle(l1TxUtils.client, config.gasSafetyMultiplier);

  // Fresh-DB replay point: the first block of the configured start checkpoint. The store's own cursor wins once
  // it exists, so this only applies on a brand-new state database.
  const fromBlock = await resolveStartBlock(node, config.withdrawalStartCheckpoint);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    poolAddress,
    portalAddress: publicConfig.portal,
    subsidyManagerAddress: subsidyManager,
    teeSigner,
    l1TxUtils,
    priceOracle,
    batchingPolicy: {
      minWithdrawalTip: config.withdrawalMinTip,
      minBatchReward: config.withdrawalMinBatchReward,
      minBatchProfit: config.withdrawalMinBatchProfit,
      minBatchProfitMarginBps: config.withdrawalMinBatchProfitMarginBps,
      allowUnprofitable: config.allowUnprofitable,
    },
    txSourceOptions: fromBlock !== undefined ? { fromBlock } : undefined,
    sanctionsScreening: config.sanctionsScreening,
    maxRetries: config.withdrawalMaxRetries,
    deferralBackoffMs: config.withdrawalDeferralBackoffMs,
    createStore: portal => state.createWithdrawalJobStore([portal]),
    onError: error => {
      console.error(`withdrawal processor error: ${error}`);
    },
  });

  await processor.start();
  return { stop: () => processor.stop() };
}

async function resolveStartBlock(node: AztecNode, startCheckpoint?: number): Promise<BlockNumber | undefined> {
  if (startCheckpoint === undefined) {
    return undefined;
  }
  const [checkpoint] = await node.getCheckpoints(CheckpointNumber(startCheckpoint), 1);
  if (!checkpoint || checkpoint.blockCount === 0) {
    throw new Error(`--withdrawal-start-checkpoint ${startCheckpoint} does not resolve to a checkpoint with blocks.`);
  }
  return checkpoint.startBlock;
}
