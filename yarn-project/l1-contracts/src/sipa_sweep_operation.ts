import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { BroadcastL1Operation } from '@oxide/oxide-lib/l1_operation_calldata.js';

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
 * Build the L1 operation that deploys and sweeps a SIPA. The operation waits on the SIPA holding
 * `sweepArgs.token`, which is what makes it safe to broadcast a sweep before the SIPA is funded.
 */
export function buildSipaSweepOperation(params: BuildSipaSweepOperationParams): BroadcastL1Operation {
  const sweep: Aggregate3Call = params.depositSubsidyManager
    ? {
        target: params.depositSubsidyManager,
        allowFailure: false,
        callData: encodeSweepForSubsidy(params.sipa, params.sweepArgs),
      }
    : { target: params.sipa, allowFailure: false, callData: encodeSweep(params.sweepArgs) };
  const readiness = {
    kind: 'balance',
    token: EthAddress.fromString(params.sweepArgs.token),
    account: EthAddress.fromString(params.sipa),
  } as const;
  const payoutToken = EthAddress.fromString(params.payoutToken);
  if (params.deployed) {
    return {
      target: EthAddress.fromString(sweep.target),
      payoutToken,
      calldata: Buffer.from(sweep.callData.slice(2), 'hex'),
      readiness,
    };
  }
  const deploy: Aggregate3Call = {
    target: params.sipaFactory,
    // We allow failure to prevent relayer grief attack where just deploying could prevent relayers from sweeping.
    allowFailure: true,
    callData: encodeDeploySIPA(params.deployArgs),
  };
  return {
    target: EthAddress.fromString(params.multicall3 ?? MULTICALL3_ADDRESS),
    payoutToken,
    calldata: Buffer.from(encodeAggregate3([deploy, sweep]).slice(2), 'hex'),
    readiness,
  };
}
