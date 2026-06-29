import { EthAddress } from '@aztec/foundation/eth-address';

import { TEEPortalContract } from '@oxide/l1-contracts/tee_portal.js';

import {
  ClaimPolicy,
  PortalContext,
  ProverPortalConfig,
  ProverPortalGasModel,
} from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';

import { ProverClaimAdaptor } from './adaptor.js';
import { gasModel as defaultGasModel } from './gas_model.js';

export interface CreatePortalConfigOptions {
  portal: TEEPortalContract;
  subsidyManager: EthAddress;
  /** Overrides for the default prover-claim gas model. */
  gasModel?: Partial<ProverPortalGasModel>;
  /** Per-portal claim thresholds. */
  policy?: Partial<ClaimPolicy>;
}

export async function createPortalConfig(options: CreatePortalConfigOptions): Promise<ProverPortalConfig> {
  const [l2Portal, token] = await Promise.all([options.portal.getL2Portal(), options.portal.getUnderlying()]);

  const context: PortalContext = {
    l1Portal: options.portal.address,
    l2Portal,
    token,
    subsidyManager: options.subsidyManager,
  };

  return {
    context,
    adaptor: new ProverClaimAdaptor(),
    gasModel: { ...defaultGasModel, ...options.gasModel },
    policy: options.policy,
  };
}
