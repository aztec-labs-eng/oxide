import { MAINNET_CHAIN_ID, MAINNET_WBTC, MAINNET_WETH } from '@oxide/l1-contracts/deposit_tokens.js';
import { ETH_USD_FEED_DECIMALS, priceFeedForChainId } from '@oxide/oxide-client/eth_usd_price_feed.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { ChainlinkPriceSource, MAINNET_BTC_USD_FEED } from './chainlink_price_source.js';
import { USD_DECIMALS } from './price_oracle.js';

const USD = 10n ** BigInt(USD_DECIMALS);
const SEPOLIA_CHAIN_ID = 11_155_111n;
const L1_TIMESTAMP = 1_700_000_000n;

describe('ChainlinkPriceSource', () => {
  let feeds: Map<string, { answer: bigint; decimals: number }>;
  let client: any;

  beforeEach(() => {
    feeds = new Map([
      [
        addressKey(priceFeedForChainId(MAINNET_CHAIN_ID)),
        { answer: 3_000n * 10n ** ETH_USD_FEED_DECIMALS, decimals: Number(ETH_USD_FEED_DECIMALS) },
      ],
      // A feed with other decimals than the ETH/USD feed, so the test sees each answer scaled by its own decimals.
      [addressKey(MAINNET_BTC_USD_FEED.address), { answer: 100_000n * 10n ** 10n, decimals: 10 }],
    ]);
    client = {
      multicall: ({ contracts: [round] }: { contracts: { address: string }[] }) => {
        const { answer, decimals } = feeds.get(addressKey(round.address))!;
        return Promise.resolve([[1n, answer, 0n, L1_TIMESTAMP, 1n], decimals, L1_TIMESTAMP]);
      },
    };
  });

  it('prices WETH as ETH and WBTC as BTC on mainnet, with the decimals of each token', async () => {
    const source = new ChainlinkPriceSource(client, MAINNET_CHAIN_ID);
    await expect(source.getTokenPrice(MAINNET_WETH)).resolves.toEqual({ usdPerToken: 3_000n * USD, decimals: 18 });
    await expect(source.getTokenPrice(MAINNET_WBTC)).resolves.toEqual({ usdPerToken: 100_000n * USD, decimals: 8 });
  });

  it('supports no token off mainnet', async () => {
    const source = new ChainlinkPriceSource(client, SEPOLIA_CHAIN_ID);
    await expect(source.supports(MAINNET_WETH)).resolves.toBe(false);
    await expect(source.supports(MAINNET_WBTC)).resolves.toBe(false);
  });
});
