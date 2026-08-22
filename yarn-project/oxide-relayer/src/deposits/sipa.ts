import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';

import { predictSIPA as predictSIPAFromRegistry } from '@oxide/l1-contracts';

import type { Hex, PublicClient } from 'viem';

export interface SIPAConstructorArgs {
  recipientCommitment: Fr;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
  /** `keccak256(registrationData)` for a registration SIPA; omitted (zero) for a plain deposit. */
  registration?: Hex;
}

export async function predictSIPA(
  publicClient: PublicClient,
  registry: EthAddress,
  args: SIPAConstructorArgs,
): Promise<EthAddress> {
  const address = await predictSIPAFromRegistry(
    publicClient,
    registry.toString(),
    args.recipientCommitment.toString(),
    args.recoveryAddress.toString(),
    args.rollupVersion,
    args.depositPool.toString(),
    args.depositFeeStore.toString(),
    args.resweepable,
    args.registration,
  );
  return EthAddress.fromString(address);
}
