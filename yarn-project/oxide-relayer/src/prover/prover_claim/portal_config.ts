import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { FinalizationRequestSource } from '../finalization_request_source.js';
import { PortalContext, ProverClaimPortalConfig, ProverPortalConfig } from '../prover_claim_lib/index.js';
import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor } from './adaptor.js';

export interface CreatePortalConfigOptions {
  portal: OxidePortalContract;
  /** Node that serves the initiation txs that carry the finalization requests. */
  node: ProverClaimAdaptorDeps['node'];
  /** The Broadcaster that the finalization requests come through. */
  broadcaster: AztecAddress;
}

async function buildContext(options: Pick<CreatePortalConfigOptions, 'portal'>): Promise<PortalContext> {
  const [l2Token, token] = await Promise.all([options.portal.getL2Token(), options.portal.getUnderlying()]);
  return { l1Portal: options.portal.address, l2Token, token };
}

/** Discovery config for the early-submit policy. */
export async function createPortalConfig(
  options: CreatePortalConfigOptions,
): Promise<ProverPortalConfig & { adaptor: ProverClaimDiscoveryAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimDiscoveryAdaptor.create({
      portal: options.portal,
      requestSource: new FinalizationRequestSource(
        options.node,
        await options.portal.getPortalDomain(),
        options.broadcaster,
      ),
    }),
  };
}

/** Config for the claim collector: its adaptor can also assemble claims for submission. */
export async function createClaimPortalConfig(
  options: Pick<CreatePortalConfigOptions, 'portal'> & { adaptorDeps: ProverClaimAdaptorDeps },
): Promise<ProverClaimPortalConfig & { adaptor: ProverClaimAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimAdaptor.create(options.adaptorDeps),
    contract: options.portal,
  };
}
