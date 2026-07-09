import type { AztecNode } from '@aztec/aztec.js/node';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';

import type { RunConfig } from '../cli/config.js';
import type { EnvRegistryPublicConfig } from '../config/env_registry.js';
import { createPriceOracle } from '../price_oracle.js';
import type { StateStore } from '../state/types.js';
import { resolveWithdrawalStartBlock } from './cursor.js';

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
    throw new Error(
      '--withdrawal-subsidy-manager (or --subsidy-manager) is required when the withdrawals mode submits L1 transactions.',
    );
  }

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = await RemoteTeeSigner.connect(enclaveUrl, portalContract);
  const priceOracle = createPriceOracle(l1TxUtils.client, config.depositSubmission.gasSafetyMultiplier);
  const fromBlock = await resolveWithdrawalStartBlock(state, node, publicConfig);
  console.log(`withdrawal processor replay start block=${fromBlock}`);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    poolAddress,
    portalAddress: publicConfig.portal,
    subsidyManagerAddress: subsidyManager,
    teeSigner,
    l1TxUtils,
    priceOracle,
    batchingPolicy: { allowUnprofitable: config.depositSubmission.allowUnprofitable },
    txSourceOptions: { fromBlock },
    sanctionsScreening: config.sanctionsScreening,
    onError: error => {
      console.error(`withdrawal processor error: ${error}`);
    },
  });

  await processor.start();
  return { stop: () => processor.stop() };
}
