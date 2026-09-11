import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';

import { type Address, type Hex, type PublicClient, encodeFunctionData, multicall3Abi } from 'viem';

import { type SweepArgs, encodeSweep, encodeSweepForSubsidy } from './sipa.js';
import { type SipaDeployArgs, encodeDeploySIPA } from './sipa_factory.js';

/** Canonical Multicall3 deployment; batches the deploy+sweep into one atomic L1 call. */
export const MULTICALL3_ADDRESS = MULTI_CALL_3_ADDRESS as Address;

/** One sub-call in an `aggregate3` batch. */
export interface Aggregate3Call {
  target: Address;
  /** When false, a reverting sub-call reverts the whole batch (the deploy+sweep is all-or-nothing). */
  allowFailure: boolean;
  callData: Hex;
}

/** Encode the `aggregate3(calls)` calldata for a Multicall3 batch. */
export function encodeAggregate3(calls: Aggregate3Call[]): Hex {
  return encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls] });
}

/** Whether an address has contract code on chain, i.e. the SIPA has already been deployed. */
export async function isContractDeployed(publicClient: PublicClient, address: Address): Promise<boolean> {
  const code = await publicClient.getCode({ address });
  return code !== undefined && code !== '0x';
}

/**
 * An L1 operation as the `SIPABroadcaster` carries it and `OperationExecutor.execute(target, calldata, payoutToken,
 * minPayout)` runs it: the executor calls `target` with `calldata` and forwards its whole `payoutToken` balance to
 * the relayer that executed it.
 */
export interface SipaSweepOperation {
  target: Address;
  payoutToken: Address;
  calldata: Hex;
}

export interface BuildSipaSweepOperationParams {
  /** Whether the SIPA already has code; decides deploy+sweep vs sweep-only. */
  deployed: boolean;
  sipa: Address;
  /** SIPAFactory an undeployed SIPA is deployed through in the deploy+sweep multicall. */
  sipaFactory: Address;
  deployArgs: SipaDeployArgs;
  /** `relayer` MUST be the operation executor: it is the address the sweep pays, and the executor forwards the payout. */
  sweepArgs: SweepArgs;
  /**
   * The subsidy manager that drives the sweep through `sweepForSubsidy`, so the sweep is measured and paid the
   * subsidy on top of the fee. Without one the SIPA is swept directly and the operation earns the fee alone.
   */
  depositSubsidyManager?: Address;
  /** The token the sweep pays the fee and the subsidy in; see `depositPayoutTokenFor`. */
  payoutToken: Address;
  multicall3?: Address;
}

/**
 * Build the L1 operation that sweeps a funded SIPA into its pool. An undeployed SIPA is deployed and swept
 * through Multicall3 `aggregate3`; an already-deployed SIPA is swept in one call, because a second `deploySIPA`
 * reverts on the create2 collision. The operation is the same bundle whoever executes it: the sweep pays the
 * executor named in `sweepArgs.relayer`, and the executor hands the payout to the relayer that ran it.
 */
export function buildSipaSweepOperation(params: BuildSipaSweepOperationParams): SipaSweepOperation {
  const sweep: Aggregate3Call = params.depositSubsidyManager
    ? {
        target: params.depositSubsidyManager,
        allowFailure: false,
        callData: encodeSweepForSubsidy(params.sipa, params.sweepArgs),
      }
    : { target: params.sipa, allowFailure: false, callData: encodeSweep(params.sweepArgs) };
  if (params.deployed) {
    return { target: sweep.target, payoutToken: params.payoutToken, calldata: sweep.callData };
  }
  // Anyone can deploy the SIPA first and make the create2 collision revert this sub-call; the broadcast calldata
  // is fixed, so a deploy that must not fail would strand the deposit for good.
  const deploy: Aggregate3Call = {
    target: params.sipaFactory,
    allowFailure: true,
    callData: encodeDeploySIPA(params.deployArgs),
  };
  return {
    target: params.multicall3 ?? MULTICALL3_ADDRESS,
    payoutToken: params.payoutToken,
    calldata: encodeAggregate3([deploy, sweep]),
  };
}
