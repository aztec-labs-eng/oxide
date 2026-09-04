import type { EthAddress } from '@aztec/aztec.js/addresses';

import { type SipaDeployArgs, type SweepArgs, encodeDeploySIPA, encodeSweepForSubsidy } from '@oxide/l1-contracts';

import type { Address, Hex } from 'viem';

import { type Aggregate3Call, encodeAggregate3 } from './multicall.js';

/** The L1 transaction target + calldata for a sweep. */
export interface SweepCall {
  to: Address;
  data: Hex;
  /** Whether the sweep rides inside a Multicall3 batch, which decides how a simulation's return data is read. */
  batched: boolean;
}

export interface BuildSweepCallParams {
  /** Whether the SIPA already has code; decides deploy+sweep vs sweep-only. */
  deployed: boolean;
  sipaFactory: EthAddress;
  sipa: EthAddress;
  /** The subsidy manager, which drives the sweep so it is measured and earns the subsidy. */
  depositSubsidyManager: EthAddress;
  multicall3: EthAddress;
  deployArgs: SipaDeployArgs;
  sweepArgs: SweepArgs;
}

/**
 * Build the sweep transaction. The sweep goes through the subsidy manager's `sweepForSubsidy`, which measures what
 * it costs and pays the subsidy for it; sweeping the SIPA directly would bridge the deposit but earn only the fee.
 *
 * An undeployed SIPA is deployed and swept atomically through Multicall3 `aggregate3`; an already-deployed SIPA is
 * swept in one call (a second `deploySIPA` would revert on the create2 collision). Both sub-calls disallow failure
 * so the batch is all-or-nothing.
 */
export function buildSweepCall(params: BuildSweepCallParams): SweepCall {
  const sweepData = encodeSweepForSubsidy(params.sipa.toString(), params.sweepArgs);
  if (params.deployed) {
    return { to: params.depositSubsidyManager.toString(), data: sweepData, batched: false };
  }

  const calls: Aggregate3Call[] = [
    {
      target: params.sipaFactory.toString(),
      allowFailure: false,
      callData: encodeDeploySIPA(params.deployArgs),
    },
    { target: params.depositSubsidyManager.toString(), allowFailure: false, callData: sweepData },
  ];
  return { to: params.multicall3.toString(), data: encodeAggregate3(calls), batched: true };
}
