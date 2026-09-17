import { OxideProverClaimRewardCollector } from '@oxide/atlatl-oxide/index.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';

import type { ChainlinkPriceOracle, L1SubmissionBatcher, RelayerL1TxUtils } from '@atlatl/atlatl-js';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import type { StateStore } from '../state/types.js';
import { withdrawalsFromStore } from './withdrawals_of.js';

/**
 * Start the prover-claim collector: it pools the prover tips this prover captured and submits them whenever they
 * cover their own gas.
 *
 * The relayer's signer is the prover. `processProverClaims` credits `msg.sender`, and the Pool pays only the
 * address recorded in `$firstProver`, so the collector can only collect what this same key proved.
 */
export async function startProverClaimCollector(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  l1TxUtils: RelayerL1TxUtils,
  l1SubmissionBatcher: L1SubmissionBatcher,
  priceOracle: ChainlinkPriceOracle,
  store: StateStore,
): Promise<OxideProverClaimRewardCollector> {
  const enclaveUrl = publicConfig.enclaveUrl;
  if (!enclaveUrl) {
    throw new Error('epoch-proofs mode requires enclaveUrl in the deployment env manifest public config.');
  }

  const subsidyManager = publicConfig.withdrawalSubsidyManager;

  const proverId = l1TxUtils.getSenderAddress();

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = await FleetSigner.connect(enclaveUrl, portalContract);

  const collector = await OxideProverClaimRewardCollector.create({
    proverId,
    poolAddress,
    portalAddresses: [publicConfig.portal],
    subsidyManagerAddresses: [subsidyManager],
    // Share the relayer's queued utils so claim sends take their turn on the one nonce with every other mode.
    l1TxUtils,
    l1SubmissionBatcher,
    nodeUrl: config.aztecNodeUrl,
    nodeApiKey: config.aztecNodeApiKey,
    signer: teeSigner,
    withdrawalsOf: withdrawalsFromStore(store, publicConfig.sipaBroadcaster, poolAddress),
    priceOracle,
    log: undefined,
  });

  await collector.start();
  console.log(`prover claim collector is running for prover ${proverId}`);
  return collector;
}
