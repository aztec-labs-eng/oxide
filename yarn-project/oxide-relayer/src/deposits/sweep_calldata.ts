import type { EthAddress } from '@aztec/aztec.js/addresses';

import { type SipaDeployArgs, type SweepArgs, encodeDeploySIPAContract, encodeSweep } from '@oxide/l1-contracts';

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
  registry: EthAddress;
  sipa: EthAddress;
  multicall3: EthAddress;
  deployArgs: SipaDeployArgs;
  sweepArgs: SweepArgs;
}

/**
 * Build the sweep transaction. An undeployed SIPA is deployed and swept atomically through Multicall3
 * `aggregate3`; an already-deployed SIPA is swept directly (a second `deploySIPAContract` would revert on
 * the create2 collision). Both sub-calls disallow failure so the batch is all-or-nothing.
 */
export function buildSweepCall(params: BuildSweepCallParams): SweepCall {
  const sweepData = encodeSweep(params.sweepArgs);
  if (params.deployed) {
    return { to: params.sipa.toString(), data: sweepData };
  }

  const calls: Aggregate3Call[] = [
    {
      target: params.registry.toString(),
      allowFailure: false,
      callData: encodeDeploySIPAContract(params.deployArgs),
    },
    { target: params.sipa.toString(), allowFailure: false, callData: sweepData },
  ];
  return { to: params.multicall3.toString(), data: encodeAggregate3(calls) };
}
