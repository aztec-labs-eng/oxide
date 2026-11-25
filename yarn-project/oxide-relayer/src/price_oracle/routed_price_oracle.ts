import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { ETH_USD_FEED_DECIMALS, priceFeedForChainId, readUsdPerEth } from '@oxide/oxide-client/eth_usd_price_feed.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import type { PublicClient } from 'viem';

import { AztecPriceSource } from './aztec_price_source.js';
import { ChainlinkPriceSource } from './chainlink_price_source.js';
import { Erc4626PriceSource } from './erc4626_price_source.js';
import { type PriceOracle, type TokenPrice, type TokenPriceSource, USD_DECIMALS } from './price_oracle.js';
import { UsdPeggedPriceSource } from './usd_pegged_price_source.js';

/** Prices each token with the first source that supports it. */
export class RoutedPriceOracle implements PriceOracle, TokenPriceSource {
  private readonly routes = new Map<string, { token: EthAddress; source: RoutedSource }>();
  private readonly ethUsdFeed: EthAddress;
  private readonly sources: RoutedSource[];

  constructor(
    private readonly client: Pick<PublicClient, 'readContract' | 'multicall'>,
    chainId: bigint,
  ) {
    this.ethUsdFeed = priceFeedForChainId(chainId);
    // The USD source comes last: off mainnet, it supports every token.
    this.sources = [
      new AztecPriceSource(client, chainId, this),
      new ChainlinkPriceSource(client, chainId),
      new Erc4626PriceSource(client, chainId, this),
      new UsdPeggedPriceSource(client, chainId),
    ];
  }

  async supports(token: EthAddress): Promise<boolean> {
    const route = await this.#routeOf(token);
    return route !== undefined;
  }

  /** USD per ETH, scaled to {@link USD_DECIMALS}. */
  async getEthPrice(): Promise<bigint> {
    const usdPerEth = await readUsdPerEth(this.client, this.ethUsdFeed);
    return usdPerEth * 10n ** (BigInt(USD_DECIMALS) - ETH_USD_FEED_DECIMALS);
  }

  async getTokenPrice(token: EthAddress): Promise<TokenPrice> {
    const route = await this.#routeOf(token);
    if (!route) {
      throw new Error(`token ${token} has no price source`);
    }
    return route.source.getTokenPrice(token);
  }

  describe(): string[] {
    return [...this.routes].map(([key, { token, source }]) => `${key} priced ${source.describe(token)}`);
  }

  async #routeOf(token: EthAddress): Promise<{ token: EthAddress; source: RoutedSource } | undefined> {
    const cached = this.routes.get(addressKey(token));
    if (cached) {
      return cached;
    }
    for (const source of this.sources) {
      const supported = await source.supports(token);
      if (supported) {
        const route = { token, source };
        this.routes.set(addressKey(token), route);
        return route;
      }
    }
    return undefined;
  }
}

type RoutedSource = TokenPriceSource & {
  /** How the source prices `token`, for a startup log. */
  describe(token: EthAddress): string;
};
