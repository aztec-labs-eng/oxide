import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';

import { predictDepositAddress } from '@oxide/l1-contracts';

import type { PublicClient } from 'viem';

export interface SipaConstructorArgs {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  subsidyManager: EthAddress;
}

/** The counterfactual create2 SIPA address for a deposit, via the registry's view. */
export async function predictSipaAddress(
  publicClient: PublicClient,
  registry: EthAddress,
  args: SipaConstructorArgs,
): Promise<EthAddress> {
  const address = await predictDepositAddress(
    publicClient,
    registry.toString(),
    args.recipientHash.toString(),
    args.recoveryAddress.toString(),
    Number(args.rollupVersion),
    args.depositPool.toString(),
    args.subsidyManager.toString(),
  );
  return EthAddress.fromString(address);
}
