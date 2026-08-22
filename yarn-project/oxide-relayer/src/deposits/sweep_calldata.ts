import type { EthAddress } from '@aztec/aztec.js/addresses';

import {
  type RegistrationSweepArgs,
  type SipaDeployArgs,
  type SweepArgs,
  encodeDeploySIPAContract,
  encodeRegistrationSweep,
  encodeSweep,
} from '@oxide/l1-contracts';

import type { Address, Hex } from 'viem';

import { type Aggregate3Call, encodeAggregate3 } from './multicall.js';

/** The L1 transaction target + calldata for a sweep. */
export interface SweepCall {
  to: Address;
  data: Hex;
}

/** The fields both sweep flavors share: where the SIPA lives and how to deploy it if it has no code yet. */
interface DeployAndSweepParams {
  /** Whether the SIPA already has code; decides deploy+sweep vs sweep-only. */
  deployed: boolean;
  registry: EthAddress;
  sipa: EthAddress;
  multicall3: EthAddress;
  deployArgs: SipaDeployArgs;
}

export interface BuildSweepCallParams extends DeployAndSweepParams {
  sweepArgs: SweepArgs;
}

export interface BuildRegistrationSweepCallParams extends DeployAndSweepParams {
  sweepArgs: RegistrationSweepArgs;
}

/**
 * Assemble the sweep tx from already-encoded sweep calldata. An undeployed SIPA is deployed and swept atomically
 * through Multicall3 `aggregate3`; an already-deployed SIPA is swept directly (a second `deploySIPAContract` would
 * revert on the create2 collision). Both sub-calls disallow failure so the batch is all-or-nothing.
 */
function deployAndSweep(params: DeployAndSweepParams, sweepData: Hex): SweepCall {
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

/** Build the plain deposit sweep transaction. */
export function buildSweepCall(params: BuildSweepCallParams): SweepCall {
  return deployAndSweep(params, encodeSweep(params.sweepArgs));
}

/**
 * Build the registration sweep transaction — the registration analogue of {@link buildSweepCall}. An undeployed
 * registration SIPA is deployed with its nonzero `registration` (in `deployArgs`) and swept through the 7-arg
 * overload atomically; a deployed one is swept directly.
 */
export function buildRegistrationSweepCall(params: BuildRegistrationSweepCallParams): SweepCall {
  return deployAndSweep(params, encodeRegistrationSweep(params.sweepArgs));
}
