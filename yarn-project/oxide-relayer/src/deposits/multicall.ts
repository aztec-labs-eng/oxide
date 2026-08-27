import type { EthAddress } from '@aztec/aztec.js/addresses';

import type { Address, PublicClient } from 'viem';

/** Whether an address has contract code on chain, i.e. the SIPA has already been deployed. */
export async function isContractDeployed(publicClient: PublicClient, address: EthAddress): Promise<boolean> {
  const code = await publicClient.getCode({ address: address.toString() as Address });
  return code !== undefined && code !== '0x';
}
