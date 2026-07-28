import { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import {
  ClaimPolicy,
  PortalContext,
  ProverClaimPortalConfig,
  ProverPortalConfig,
  SubsidyModel,
} from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor } from './adaptor.js';

// Cap prover-claim batches at 100 items unless the operator overrides it. Without a cap the estimator would
// quote every discovered claim at once, overshoot the tx gas cap, then trim and re-quote one at a time until
// it fits — many wasted quotes. A fixed cap keeps the starting batch well inside the gas limit.
const DEFAULT_MAX_ITEMS_PER_BATCH = 100;

export interface CreatePortalConfigOptions {
  portal: OxidePortalContract;
  subsidyManager: EthAddress;
  subsidyModel: SubsidyModel;
  policy?: Partial<ClaimPolicy>;
}

async function buildContext(options: CreatePortalConfigOptions): Promise<PortalContext> {
  const [l2Portal, token] = await Promise.all([options.portal.getL2Portal(), options.portal.getUnderlying()]);
  return { l1Portal: options.portal.address, l2Portal, token, subsidyManager: options.subsidyManager };
}

/** Discovery-only config for the early-submit policy. */
export async function createPortalConfig(
  options: CreatePortalConfigOptions,
): Promise<ProverPortalConfig & { adaptor: ProverClaimDiscoveryAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimDiscoveryAdaptor.create(options),
    subsidyModel: options.subsidyModel,
    policy: { maxItemsPerBatch: DEFAULT_MAX_ITEMS_PER_BATCH, ...options.policy },
  };
}

/** Config for the claim collector: its adaptor can also assemble claims for submission. */
export async function createClaimPortalConfig(
  options: CreatePortalConfigOptions & { adaptorDeps: ProverClaimAdaptorDeps },
): Promise<ProverClaimPortalConfig & { adaptor: ProverClaimAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimAdaptor.create(options.adaptorDeps),
    subsidyModel: options.subsidyModel,
    policy: { maxItemsPerBatch: DEFAULT_MAX_ITEMS_PER_BATCH, ...options.policy },
  };
}
