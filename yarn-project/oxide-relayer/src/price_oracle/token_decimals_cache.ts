import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { addressKey } from '@oxide/watcher-lib/address-key';

import { type PublicClient, erc20Abi } from 'viem';

export class TokenDecimalsCache {
  private readonly decimals = new Map<string, number>();

  constructor(private readonly client: Pick<PublicClient, 'readContract'>) {}

  async of(token: EthAddress): Promise<number> {
    const cached = this.decimals.get(addressKey(token));
    if (cached !== undefined) {
      return cached;
    }
    const decimals = await this.client.readContract({
      address: token.toString(),
      abi: erc20Abi,
      functionName: 'decimals',
    });
    this.decimals.set(addressKey(token), decimals);
    return decimals;
  }
}
