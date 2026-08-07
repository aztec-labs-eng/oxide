import type { AztecNode } from '@aztec/aztec.js/node';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import { assertProfitGateSupported, createPriceOracle } from '../price_oracle.js';
import type { StateStore } from '../state/types.js';

/** Start the Atlatl withdrawal processor for the configured portal and enclave. */
export async function startWithdrawalProcessor(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  l1TxUtils: L1TxUtils,
  node: AztecNode,
  priceFeed: EthAddress | undefined,
): Promise<OxideTippedWithdrawalProcessor> {
  const enclaveUrl = publicConfig.enclaveUrl;
  if (!enclaveUrl) {
    throw new Error('withdrawals mode requires enclaveUrl in the deployment env manifest public config.');
  }

  const subsidyManager = config.withdrawalSubsidyManager;
  if (!subsidyManager) {
    throw new Error('--withdrawal-subsidy-manager is required when the withdrawals mode submits L1 transactions.');
  }

  // This function only runs when withdrawal submission is enabled, so the gate reduces to feed-or-unprofitable.
  assertProfitGateSupported(true, config.allowUnprofitable, !!priceFeed, 'Withdrawal batch');

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = await FleetSigner.connect(enclaveUrl, portalContract);
  const priceOracle = createPriceOracle(l1TxUtils.client, config.gasSafetyMultiplier, priceFeed);

  // Fresh-DB replay point: the first block of the configured start checkpoint. The store's own cursor wins once
  // it exists, so this only applies on a brand-new state database.
  const fromBlock = await resolveStartBlock(node, config.withdrawalStartCheckpoint);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    poolAddress,
    portalAddress: publicConfig.portal,
    subsidyManagerAddress: subsidyManager,
    operationExecutor: publicConfig.operationExecutor,
    teeSigner,
    l1TxUtils,
    priceOracle,
    batchingPolicy: {
      minWithdrawalTip: config.withdrawalMinTip,
      minBatchProfit: config.withdrawalMinBatchProfit,
      minBatchProfitMarginBps: config.withdrawalMinBatchProfitMarginBps,
    },
    allowUnprofitable: config.allowUnprofitable,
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
  return processor;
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
