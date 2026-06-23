import type { EthAddress } from '@aztec/aztec.js/addresses';

import { RegistryAbi, SIPAAbi } from '@oxide/l1-contracts';

import { type Address, type Hex, encodeFunctionData } from 'viem';

import { type Aggregate3Call, encodeAggregate3 } from './multicall.js';

/** Constructor inputs that fix the SIPA's deterministic create2 address. */
export interface SipaDeployArgs {
  recipientHash: Hex;
  recoveryAddress: Address;
  rollupVersion: bigint;
  depositPool: Address;
  depositFeeStore: Address;
}

/** Inputs for `SIPA.sweep(token, relayer, subsidyManager)`. */
export interface SweepArgs {
  token: Address;
  /** Address credited the pool's tip. */
  relayer: Address;
  subsidyManager: Address;
}

export function encodeDeployDeposit(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: RegistryAbi,
    functionName: 'deployDeposit',
    args: [args.recipientHash, args.recoveryAddress, args.rollupVersion, args.depositPool, args.depositFeeStore],
  });
}

export function encodeSweep(args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [args.token, args.relayer, args.subsidyManager],
  });
}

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
 * `aggregate3`; an already-deployed SIPA is swept directly (a second `deployDeposit` would revert on
 * the create2 collision). Both sub-calls disallow failure so the batch is all-or-nothing.
 */
export function buildSweepCall(params: BuildSweepCallParams): SweepCall {
  const sweepData = encodeSweep(params.sweepArgs);
  if (params.deployed) {
    return { to: params.sipa.toString() as Address, data: sweepData };
  }

  const calls: Aggregate3Call[] = [
    {
      target: params.registry.toString() as Address,
      allowFailure: false,
      callData: encodeDeployDeposit(params.deployArgs),
    },
    { target: params.sipa.toString() as Address, allowFailure: false, callData: sweepData },
  ];
  return { to: params.multicall3.toString() as Address, data: encodeAggregate3(calls) };
}
