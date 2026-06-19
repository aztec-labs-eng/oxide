import { PortalGasModel } from '@atlatl/atlatl-js/index.js';

import { WITHDRAW_OPERATION_SELECTOR } from './adaptor.js';
import * as config from './config.js';

export const gasModel: PortalGasModel = {
  operations: new Map([[WITHDRAW_OPERATION_SELECTOR, config.PORTAL_GAS_MODEL__OPERATION__WITHDRAW]]),
  releaseFundsGas: config.PORTAL_GAS_MODEL__RELEASE_FUNDS_GAS,
  subsidyGas: config.PORTAL_GAS_MODEL__SUBSIDY_GAS,
  subsideReleaseFundsGas: config.PORTAL_GAS_MODEL__SUBSIDE_RELEASE_FUNDS_GAS,
};
