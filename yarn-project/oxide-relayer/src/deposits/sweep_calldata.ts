import type { EthAddress } from '@aztec/aztec.js/addresses';

import { type SipaDeployArgs, encodeSweepWithRefund } from '@oxide/l1-contracts';

import type { Address, Hex } from 'viem';

/** The L1 transaction target + calldata for a sweep. */
export interface SweepCall {
  to: Address;
  data: Hex;
}

export interface BuildSweepCallParams {
  /** The manager whose `sweepWithRefund` entry the relayer transacts at; it meters the tx and pays the refund. */
  subsidyManager: EthAddress;
  sipaFactory: EthAddress;
  deployArgs: SipaDeployArgs;
  token: EthAddress;
  intentData: Hex;
  proofs: Hex;
}

/**
 * Build the sweep transaction: always the manager's `sweepWithRefund` entry, which deploys the clone when absent
 * and sweeps in the same tx. The entry pays the fee and the metered refund to the tx sender, so it must be sent
 * top-level from a codeless EOA.
 */
export function buildSweepCall(params: BuildSweepCallParams): SweepCall {
  return {
    to: params.subsidyManager.toString(),
    data: encodeSweepWithRefund({
      factory: params.sipaFactory.toString(),
      implementation: params.deployArgs.implementation,
      recoveryAddress: params.deployArgs.recoveryAddress,
      rollupVersion: params.deployArgs.rollupVersion,
      depositPool: params.deployArgs.depositPool,
      depositFeeStore: params.deployArgs.depositFeeStore,
      resweepable: params.deployArgs.resweepable,
      token: params.token.toString(),
      intentData: params.intentData,
      proofs: params.proofs,
    }),
  };
}
