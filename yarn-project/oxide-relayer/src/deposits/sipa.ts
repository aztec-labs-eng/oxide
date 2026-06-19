import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';

import type { PublicClient } from 'viem';

import { SipaRegistryAbi } from './abi.js';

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
  const address = await publicClient.readContract({
    address: registry.toString(),
    abi: SipaRegistryAbi,
    functionName: 'predictDepositAddress',
    args: [
      args.recipientHash.toString(),
      args.recoveryAddress.toString(),
      Number(args.rollupVersion),
      args.depositPool.toString(),
      args.subsidyManager.toString(),
    ],
  });
  return EthAddress.fromString(address);
}
