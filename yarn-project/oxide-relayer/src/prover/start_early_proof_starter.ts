import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';

import { ProfitablePartialEpochProofStarter } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import type { ChainlinkPriceOracle } from '@atlatl/atlatl-js';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import type { StateStore } from '../state/types.js';
import { withdrawalsFromStore } from './withdrawals_of.js';

/**
 * Start the proof starter: it watches checkpoints and asks the prover node to prove the current epoch prefix
 * whenever the withdrawal prover tips make proving it profitable. Runs until the returned starter is stopped.
 */
export async function startEarlyProofStarter(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  l1TxUtils: L1TxUtils,
  priceOracle: ChainlinkPriceOracle,
  store: StateStore,
): Promise<ProfitablePartialEpochProofStarter> {
  if (!config.proverNodeUrl) {
    throw new Error('early proof starter requires --prover-node-url or OXIDE_RELAYER_PROVER_NODE_URL.');
  }

  const subsidyManager = publicConfig.withdrawalSubsidyManager;

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();

  const starter = await ProfitablePartialEpochProofStarter.create({
    nodeUrl: config.aztecNodeUrl,
    nodeApiKey: config.aztecNodeApiKey,
    proverNodeUrl: config.proverNodeUrl,
    l1Client: l1TxUtils.client,
    poolAddress,
    portalAddresses: [publicConfig.portal],
    subsidyManagerAddresses: [subsidyManager],
    rewardRecipient: l1TxUtils.getSenderAddress(),
    withdrawalsOf: withdrawalsFromStore(store, publicConfig.sipaBroadcaster, poolAddress),
    priceOracle,
    earlySubmitPolicy: config.earlyProofPolicy,
    onError: error => {
      console.error(`early proof starter error: ${error}`);
    },
  });

  await starter.start();
  console.log('early proof starter is running');
  return starter;
}
