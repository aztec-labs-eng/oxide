import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';

import { OxidePartialEpochPublisher } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import type { RunConfig } from '../cli/config.js';
import type { EnvRegistryPublicConfig } from '../config/env_registry.js';

export interface EarlyProofRuntime {
  stop(): Promise<void>;
}

/**
 * Start Atlatl's partial-epoch publisher for withdrawal prover tips. It publishes once the epoch's accrued
 * tips reach the operator's static `--early-proof-min-reward` threshold; the tips themselves are enforced
 * on-chain when the claims are collected.
 */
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

  const publisher = await OxidePartialEpochPublisher.createWithWithdrawalSubsidyManager({
    nodeUrl: config.aztecNodeUrl,
    proverNodeUrl: config.proverNodeUrl,
    l1Client: l1TxUtils.client,
    poolAddress,
    portalAddresses: [publicConfig.portal],
    subsidyManagerAddresses: [subsidyManager],
    rewardRecipient: l1TxUtils.getSenderAddress(),
    earlySubmitPolicy: config.earlyProofPolicy,
    onError: error => {
      console.error(`early proof publisher error: ${error}`);
    },
  });

  await publisher.start();
  console.log('early proof publisher started');
  return { stop: () => publisher.stop() };
}
