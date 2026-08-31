import type { Address, PublicClient } from 'viem';

import { ResolverV2Abi } from './artifacts.js';

/** The deposit-intent implementation a `ResolverV2` module's resolutions clone. Immutable per module deploy. */
export async function readDepositSIPAV2Implementation(
  publicClient: PublicClient,
  resolverV2: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: resolverV2,
    abi: ResolverV2Abi,
    functionName: 'DEPOSIT_SIPA_V2_IMPLEMENTATION',
  } as any)) as Address;
}
