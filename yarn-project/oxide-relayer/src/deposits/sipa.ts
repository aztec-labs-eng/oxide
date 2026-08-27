import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Buffer32 } from '@aztec/foundation/buffer';

import { predictSIPA as predictSIPAFromFactory } from '@oxide/l1-contracts';

import type { PublicClient } from 'viem';

export interface SIPAConstructorArgs {
  /** The intent implementation the clone proxies; the intent type. */
  implementation: EthAddress;
  /** keccak256(intentData); the single word the SIPA address commits to. */
  intentHash: Buffer32;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
}

export async function predictSIPA(
  publicClient: PublicClient,
  sipaFactory: EthAddress,
  args: SIPAConstructorArgs,
): Promise<EthAddress> {
  const address = await predictSIPAFromFactory(
    publicClient,
    sipaFactory.toString(),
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
