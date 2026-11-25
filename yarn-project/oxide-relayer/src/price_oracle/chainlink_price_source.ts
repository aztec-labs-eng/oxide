import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID, MAINNET_WBTC, MAINNET_WETH } from '@oxide/l1-contracts/deposit_tokens.js';
import {
  type ChainlinkFeedClient,
  ETH_USD_MAX_PRICE_AGE_SECONDS,
  priceFeedForChainId,
  readUsdFeedAnswer,
} from '@oxide/oxide-client/eth_usd_price_feed.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { type TokenPrice, type TokenPriceSource, USD_DECIMALS } from './price_oracle.js';

/** It has the 1h heartbeat of the ETH/USD feed, so it gets the same max age. */
export const MAINNET_BTC_USD_FEED: UsdFeed = {
  address: EthAddress.fromString('0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c'),
  maxAgeSeconds: ETH_USD_MAX_PRICE_AGE_SECONDS,
};

/** Prices each token at the Chainlink USD price of the asset it tracks. */
export class ChainlinkPriceSource implements TokenPriceSource {
  private readonly routes: Map<string, { feed: UsdFeed; decimals: number }>;

  constructor(
    private readonly client: ChainlinkFeedClient,
    chainId: bigint,
  ) {
    const ethUsdFeed: UsdFeed = {
      address: priceFeedForChainId(chainId),
      maxAgeSeconds: ETH_USD_MAX_PRICE_AGE_SECONDS,
    };
    this.routes = new Map(
      chainId === MAINNET_CHAIN_ID
        ? [
            [addressKey(MAINNET_WETH), { feed: ethUsdFeed, decimals: 18 }],
            // WBTC is priced as BTC: the WBTC/BTC feed has a 24h heartbeat, too slow for a quote.
            [addressKey(MAINNET_WBTC), { feed: MAINNET_BTC_USD_FEED, decimals: 8 }],
          ]
        : [],
    );
  }

  supports(token: EthAddress): Promise<boolean> {
    return Promise.resolve(this.routes.has(addressKey(token)));
  }

  async getTokenPrice(token: EthAddress): Promise<TokenPrice> {
    const route = this.routes.get(addressKey(token));
    if (!route) {
      throw new Error(`token ${token} has no Chainlink feed`);
    }
    const { address, maxAgeSeconds } = route.feed;
    const { answer, decimals: feedDecimals } = await readUsdFeedAnswer(this.client, address, maxAgeSeconds);
    const usdPerToken = (answer * 10n ** BigInt(USD_DECIMALS)) / 10n ** feedDecimals;
    return { usdPerToken, decimals: route.decimals };
  }

  describe(token: EthAddress): string {
    return `with the Chainlink feed ${this.routes.get(addressKey(token))?.feed.address}`;
  }
}

type UsdFeed = { address: EthAddress; maxAgeSeconds: bigint };
