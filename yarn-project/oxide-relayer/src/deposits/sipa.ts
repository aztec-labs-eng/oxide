import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Buffer32 } from '@aztec/foundation/buffer';

import { predictSIPA as predictSIPAFromRegistry } from '@oxide/l1-contracts';

import type { PublicClient } from 'viem';

export interface SIPAConstructorArgs {
  implementation: EthAddress;
  intentHash: Buffer32;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
}

export async function predictSIPA(
  publicClient: PublicClient,
  registry: EthAddress,
  args: SIPAConstructorArgs,
): Promise<EthAddress> {
  const address = await predictSIPAFromRegistry(
    publicClient,
    registry.toString(),
    args.implementation.toString(),
    args.intentHash.toString(),
    args.recoveryAddress.toString(),
    args.rollupVersion,
    args.depositPool.toString(),
    args.depositFeeStore.toString(),
    args.resweepable,
  );
  return EthAddress.fromString(address);
}
