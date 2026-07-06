import { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import {
  ClaimPolicy,
  PortalContext,
  ProverClaimPortalConfig,
  ProverPortalConfig,
  ProverPortalGasModel,
} from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor } from './adaptor.js';
import { gasModel as defaultGasModel } from './gas_model.js';

export interface CreatePortalConfigOptions {
  portal: OxidePortalContract;
  subsidyManager: EthAddress;
  /** Overrides for the default prover-claim gas model. */
  gasModel?: Partial<ProverPortalGasModel>;
  /** Per-portal claim thresholds. */
  policy?: Partial<ClaimPolicy>;
}

async function buildContext(options: CreatePortalConfigOptions): Promise<PortalContext> {
  const [l2Portal, token] = await Promise.all([options.portal.getL2Portal(), options.portal.getUnderlying()]);
  return { l1Portal: options.portal.address, l2Portal, token, subsidyManager: options.subsidyManager };
}

/** Discovery-only config for the early-submit policy. */
export async function createPortalConfig(options: CreatePortalConfigOptions): Promise<ProverPortalConfig> {
  return {
    context: await buildContext(options),
    adaptor: new ProverClaimDiscoveryAdaptor(),
    gasModel: { ...defaultGasModel, ...options.gasModel },
    policy: options.policy,
  };
}

/** Config for the claim collector: its adaptor can also assemble claims for submission. */
export async function createClaimPortalConfig(
  options: CreatePortalConfigOptions & { adaptorDeps: ProverClaimAdaptorDeps },
): Promise<ProverClaimPortalConfig> {
  return {
    context: await buildContext(options),
    adaptor: new ProverClaimAdaptor(options.adaptorDeps),
    gasModel: { ...defaultGasModel, ...options.gasModel },
    policy: options.policy,
  };
}
