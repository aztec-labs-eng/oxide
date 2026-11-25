import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID, MAINNET_USDC } from '@oxide/l1-contracts/deposit_tokens.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { type PublicClient, erc4626Abi } from 'viem';

import { type TokenPrice, type TokenPriceSource, tokenToUsd } from './price_oracle.js';
import { TokenDecimalsCache } from './token_decimals_cache.js';
import { MAINNET_USDS } from './usd_pegged_price_source.js';

export const MAINNET_SUSDS = EthAddress.fromString('0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD');
export const MAINNET_STEAKUSDC = EthAddress.fromString('0xbeef088055857739c12cd3765f20b7679def0f51');

/** Prices a known ERC-4626 share on mainnet at its live vault rate, with the asset priced by `assetPrices`. */
export class Erc4626PriceSource implements TokenPriceSource {
  private readonly vaultAssets: ReadonlyMap<string, EthAddress>;
  private readonly decimals: TokenDecimalsCache;

  constructor(
    private readonly client: Pick<PublicClient, 'readContract'>,
    chainId: bigint,
    private readonly assetPrices: TokenPriceSource,
  ) {
    this.vaultAssets = chainId === MAINNET_CHAIN_ID ? MAINNET_VAULT_ASSETS : new Map();
    this.decimals = new TokenDecimalsCache(client);
  }

  supports(token: EthAddress): Promise<boolean> {
    const asset = this.vaultAssets.get(addressKey(token));
    return asset ? this.assetPrices.supports(asset) : Promise.resolve(false);
  }

  async getTokenPrice(token: EthAddress): Promise<TokenPrice> {
    const asset = this.vaultAssets.get(addressKey(token));
    if (!asset) {
      throw new Error(`token ${token} has no price: it is not a known ERC-4626 share`);
    }
    const [decimals, assetPrice] = await Promise.all([this.decimals.of(token), this.assetPrices.getTokenPrice(asset)]);
    const assetsPerShare = await this.client.readContract({
      address: token.toString(),
      abi: erc4626Abi,
      functionName: 'convertToAssets',
      args: [10n ** BigInt(decimals)],
    });
    return { usdPerToken: tokenToUsd(assetsPerShare, assetPrice), decimals };
  }

  describe(token: EthAddress): string {
    return `as an ERC-4626 share of ${this.vaultAssets.get(addressKey(token))}, at the vault rate`;
  }
}

/** Address key of each known vault on mainnet, to its asset. */
const MAINNET_VAULT_ASSETS = new Map([
  [addressKey(MAINNET_SUSDS), MAINNET_USDS],
  [addressKey(MAINNET_STEAKUSDC), MAINNET_USDC],
]);
