import type { AztecNode } from '@aztec/aztec.js/node';
import { createExtendedL1Client } from '@aztec/ethereum/client';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';

import type { RunConfig } from '../cli/config.js';
import type { EnvRegistryPublicConfig } from '../config/env_registry.js';
import { getL1PublicClient } from '../deposits/l1_utils.js';
import type { LoadedSigner } from '../signers/index.js';
import type { StateStore } from '../state/types.js';
import { resolveWithdrawalStartBlock } from './cursor.js';
import { createWithdrawalPriceOracle } from './price_oracle.js';

export interface WithdrawalRuntime {
  stop(): Promise<void>;
}

/** Start the Atlatl withdrawal processor for the configured portal and enclave. */
export async function startWithdrawals(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  signer: LoadedSigner,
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

  const { publicClient } = await getL1PublicClient(config.l1RpcUrl, node);
  const l1Signer = createExtendedL1Client([config.l1RpcUrl], signer.account, publicClient.chain);

  const portalContract = new OxidePortalContract(l1Signer, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = await RemoteTeeSigner.connect(enclaveUrl, portalContract);
  const priceOracle = createWithdrawalPriceOracle(publicClient, config.depositSubmission.gasSafetyMultiplier);
  const fromBlock = await resolveWithdrawalStartBlock(state, node, publicConfig);
  console.log(`withdrawal processor replay start block=${fromBlock}`);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    poolAddress,
    portalAddress: publicConfig.portal,
    subsidyManagerAddress: subsidyManager,
    teeSigner,
    l1Signer,
    priceOracle,
    batchingPolicy: { allowUnprofitable: config.depositSubmission.allowUnprofitable },
    txSourceOptions: { fromBlock },
    onError: error => {
      console.error(`withdrawal processor error: ${error}`);
    },
  });

  await processor.start();
  return { stop: () => processor.stop() };
}
