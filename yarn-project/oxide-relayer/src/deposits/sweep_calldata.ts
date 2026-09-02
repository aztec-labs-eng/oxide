import type { EthAddress } from '@aztec/aztec.js/addresses';

import { type SipaDeployArgs, type SweepArgs, encodeDeploySIPA, encodeSweep } from '@oxide/l1-contracts';

import type { Address, Hex } from 'viem';

import { type Aggregate3Call, encodeAggregate3 } from './multicall.js';

/** The L1 transaction target + calldata for a sweep. */
export interface SweepCall {
  to: Address;
  data: Hex;
}

export interface BuildSweepCallParams {
  /** Whether the SIPA already has code; decides deploy+sweep vs sweep-only. */
  deployed: boolean;
  sipaFactory: EthAddress;
  sipa: EthAddress;
  multicall3: EthAddress;
  deployArgs: SipaDeployArgs;
  sweepArgs: SweepArgs;
  /** Diagnostic calls allow sub-calls to return their revert data instead of masking it in Multicall3. */
  allowFailure?: boolean;
}

/**
 * Build the sweep transaction. An undeployed SIPA is deployed and swept atomically through Multicall3
 * `aggregate3`; an already-deployed SIPA is swept directly (a second `deploySIPA` would revert on
 * the create2 collision). Both sub-calls disallow failure so the batch is all-or-nothing.
 */
export function buildSweepCall(params: BuildSweepCallParams): SweepCall {
  const sweepData = encodeSweep(params.sweepArgs);
  if (params.deployed) {
    return { to: params.sipa.toString(), data: sweepData };
  }

  const calls: Aggregate3Call[] = [
    {
      target: params.sipaFactory.toString(),
      allowFailure: params.allowFailure ?? false,
      callData: encodeDeploySIPA(params.deployArgs),
    },
    { target: params.sipa.toString(), allowFailure: params.allowFailure ?? false, callData: sweepData },
  ];
  return { to: params.multicall3.toString(), data: encodeAggregate3(calls) };
}
