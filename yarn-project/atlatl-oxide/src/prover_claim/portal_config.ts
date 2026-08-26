import { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { EarlySubmitPortalConfig } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { PortalContext, ProverClaimPortalConfig } from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor } from './adaptor.js';

export interface CreatePortalConfigOptions {
  portal: OxidePortalContract;
  subsidyManager: EthAddress;
}

async function buildContext(options: CreatePortalConfigOptions): Promise<PortalContext> {
  const [l2Portal, token] = await Promise.all([options.portal.getL2Portal(), options.portal.getUnderlying()]);
  return { l1Portal: options.portal.address, l2Portal, token, subsidyManager: options.subsidyManager };
}

export async function createPortalConfig(
  options: CreatePortalConfigOptions,
): Promise<EarlySubmitPortalConfig & { adaptor: ProverClaimDiscoveryAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimDiscoveryAdaptor.create(options),
    quoteProverSubsidy: () => Promise.resolve(0n),
  };
}

/** Config for the claim collector: its adaptor can also assemble claims for submission. */
export async function createClaimPortalConfig(
  options: CreatePortalConfigOptions & { adaptorDeps: ProverClaimAdaptorDeps },
): Promise<ProverClaimPortalConfig & { adaptor: ProverClaimAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimAdaptor.create(options.adaptorDeps),
  };
}
