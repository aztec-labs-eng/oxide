import { ProverPortalGasModel } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';

import * as config from './config.js';

export const gasModel: ProverPortalGasModel = {
  releaseFundsGas: config.PROVER_PORTAL_GAS_MODEL__RELEASE_FUNDS_GAS,
  subsidyGas: config.PROVER_PORTAL_GAS_MODEL__SUBSIDY_GAS,
  subsideReleaseFundsGas: config.PROVER_PORTAL_GAS_MODEL__SUBSIDE_RELEASE_FUNDS_GAS,
};

/** Estimated gas for the Portal's prover-claim verification of one claim. */
export function estimateProverClaimOperationGas(): bigint {
  return config.PROVER_CLAIM__OPERATION_GAS;
}
