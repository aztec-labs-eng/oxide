import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';

import { ProfitablePartialEpochPublisher } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import type { RunConfig } from '../cli/config.js';
import type { EnvRegistryPublicConfig } from '../config/env_registry.js';
import { createPriceOracle } from '../price_oracle.js';

export interface EarlyProofRuntime {
  stop(): Promise<void>;
}

/** Start Atlatl's profitable partial-epoch publisher for withdrawal prover tips. */
export async function startEarlyProofPublisher(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  l1TxUtils: L1TxUtils,
): Promise<EarlyProofRuntime> {
  if (!config.proverNodeUrl) {
    throw new Error('early proof publisher requires --prover-node-url or OXIDE_RELAYER_PROVER_NODE_URL.');
  }

  const subsidyManager = config.withdrawalSubsidyManager;
  if (!subsidyManager) {
    throw new Error('--withdrawal-subsidy-manager is required when early withdrawal proofs are enabled.');
  }

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const priceOracle = createPriceOracle(l1TxUtils.client, config.gasSafetyMultiplier);

  const publisher = await ProfitablePartialEpochPublisher.createWithWithdrawalSubsidyManager({
    nodeUrl: config.aztecNodeUrl,
    proverNodeUrl: config.proverNodeUrl,
    l1Client: l1TxUtils.client,
    poolAddress,
    portalAddresses: [publicConfig.portal],
    subsidyManagerAddresses: [subsidyManager],
    rewardRecipient: l1TxUtils.getSenderAddress(),
    priceOracle,
    earlySubmitPolicy: config.earlyProofPolicy,
    onError: error => {
      console.error(`early proof publisher error: ${error}`);
    },
  });

  await publisher.start();
  console.log('early proof publisher started');
  return { stop: () => publisher.stop() };
}
