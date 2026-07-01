import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';

import { predictSIPA as predictSIPAFromRegistry } from '@oxide/l1-contracts';

import type { PublicClient } from 'viem';

export interface SIPAConstructorArgs {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
}

export async function predictSIPA(
  publicClient: PublicClient,
  registry: EthAddress,
  args: SIPAConstructorArgs,
): Promise<EthAddress> {
  const address = await predictSIPAFromRegistry(
    publicClient,
    registry.toString(),
    args.recipientHash.toString(),
    args.recoveryAddress.toString(),
    args.rollupVersion,
    args.depositPool.toString(),
    args.depositFeeStore.toString(),
  );
  return EthAddress.fromString(address);
}
