import { OxidePortalAbi } from '@oxide/l1-contracts';

import { PortalGasModel } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { type Hex, decodeFunctionData, hexToBytes } from 'viem';

import * as config from './config.js';

export const gasModel: PortalGasModel = {
  releaseFundsGas: config.PORTAL_GAS_MODEL__RELEASE_FUNDS_GAS,
  subsidyGas: config.PORTAL_GAS_MODEL__SUBSIDY_GAS,
  subsideReleaseFundsGas: config.PORTAL_GAS_MODEL__SUBSIDE_RELEASE_FUNDS_GAS,
};

/** EIP-2028 calldata cost: 16 gas per nonzero byte, 4 per zero byte. */
function calldataGas(data: Hex): bigint {
  let gas = 0n;
  for (const byte of hexToBytes(data)) {
    gas += byte === 0 ? 4n : 16n;
  }
  return gas;
}

/**
 * Gas for the Portal's `processWithdrawal` call: the exact `processData` calldata cost
 * plus the `withdraw` operation gas, which varies by the Outbox membership path length.
 */
export function estimateWithdrawOperationGas(processData: Hex): bigint {
  const { args } = decodeFunctionData({ abi: OxidePortalAbi, data: processData });
  const pathLength = BigInt((args[0] as { path: readonly Hex[] }).path.length);
  return (
    calldataGas(processData) +
    config.PORTAL_GAS_MODEL__OPERATION__WITHDRAW_EXEC_BASE +
    config.PORTAL_GAS_MODEL__OPERATION__WITHDRAW_EXEC_PER_PATH_ELEMENT * pathLength
  );
}
