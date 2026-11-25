import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID, MAINNET_DAI, MAINNET_WBTC, MAINNET_WETH } from '@oxide/l1-contracts/deposit_tokens.js';
import { ETH_USD_FEED_DECIMALS, priceFeedForChainId } from '@oxide/oxide-client/eth_usd_price_feed.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { MAINNET_AZTEC, MAINNET_AZTEC_POOL_ID } from './aztec_price_source.js';
import { MAINNET_BTC_USD_FEED } from './chainlink_price_source.js';
import { MAINNET_SUSDS } from './erc4626_price_source.js';
import { USD_DECIMALS } from './price_oracle.js';
import { RoutedPriceOracle } from './routed_price_oracle.js';
import { MAINNET_USDS } from './usd_pegged_price_source.js';

const USD = 10n ** BigInt(USD_DECIMALS);
const SEPOLIA_CHAIN_ID = 11_155_111n;
const L1_TIMESTAMP = 1_700_000_000n;
/** AZTEC per ETH in the pool. Its `sqrtPriceX96` is the square root of it times 2**96. */
const AZTEC_PER_ETH = 10_000n;
const AZTEC_SQRT_PRICE_X96 = 100n * 2n ** 96n;
const USDS_PER_SUSDS = 105n * 10n ** 16n;

describe('RoutedPriceOracle', () => {
  let feeds: Map<string, bigint>;
  let tokenDecimals: Map<string, number>;
  let client: any;

  beforeEach(() => {
    feeds = new Map([
      [addressKey(priceFeedForChainId(MAINNET_CHAIN_ID)), 3_000n * 10n ** ETH_USD_FEED_DECIMALS],
      [addressKey(MAINNET_BTC_USD_FEED.address), 100_000n * 10n ** 8n],
    ]);
    tokenDecimals = new Map([
      [addressKey(MAINNET_DAI), 18],
      [addressKey(MAINNET_USDS), 18],
      [addressKey(MAINNET_SUSDS), 18],
      [addressKey(MAINNET_WETH), 18],
      [addressKey(MAINNET_WBTC), 8],
      [addressKey(MAINNET_AZTEC), 18],
    ]);
    client = {
      readContract: ({ address, functionName }: { address: string; functionName: string }) => {
        switch (functionName) {
          case 'getSlot0':
            return Promise.resolve([AZTEC_SQRT_PRICE_X96, 0, 0, 0]);
          case 'convertToAssets':
            return Promise.resolve(USDS_PER_SUSDS);
          case 'decimals':
            return Promise.resolve(tokenDecimals.get(addressKey(address))!);
          default:
            return Promise.reject(new Error(`unexpected call ${functionName} on ${address}`));
        }
      },
      multicall: ({ contracts: [round] }: { contracts: { address: string }[] }) =>
        Promise.resolve([[1n, feeds.get(addressKey(round.address))!, 0n, L1_TIMESTAMP, 1n], 8, L1_TIMESTAMP]),
    };
  });

  it('prices ETH with the chain feed, scaled to 18 decimals', async () => {
    const oracle = new RoutedPriceOracle(client, MAINNET_CHAIN_ID);
    await expect(oracle.getEthPrice()).resolves.toBe(3_000n * USD);
  });

  it('routes each token to the source that prices it on mainnet', async () => {
    const oracle = new RoutedPriceOracle(client, MAINNET_CHAIN_ID);
    await expect(oracle.getTokenPrice(MAINNET_WBTC)).resolves.toEqual({ usdPerToken: 100_000n * USD, decimals: 8 });
    await expect(oracle.getTokenPrice(MAINNET_AZTEC)).resolves.toEqual({
      usdPerToken: (3_000n * USD) / AZTEC_PER_ETH,
      decimals: 18,
    });
    await expect(oracle.getTokenPrice(MAINNET_SUSDS)).resolves.toEqual({ usdPerToken: USDS_PER_SUSDS, decimals: 18 });
    await expect(oracle.getTokenPrice(MAINNET_DAI)).resolves.toEqual({ usdPerToken: USD, decimals: 18 });
  });

  it('supports no other token on mainnet', async () => {
    const oracle = new RoutedPriceOracle(client, MAINNET_CHAIN_ID);
    const token = EthAddress.random();
    await expect(oracle.supports(token)).resolves.toBe(false);
    await expect(oracle.getTokenPrice(token)).rejects.toThrow(`token ${token} has no price source`);
  });

  it('prices WETH, WBTC and AZTEC at one USD off mainnet', async () => {
    const oracle = new RoutedPriceOracle(client, SEPOLIA_CHAIN_ID);
    await expect(oracle.getTokenPrice(MAINNET_WETH)).resolves.toEqual({ usdPerToken: USD, decimals: 18 });
    await expect(oracle.getTokenPrice(MAINNET_WBTC)).resolves.toEqual({ usdPerToken: USD, decimals: 8 });
    await expect(oracle.getTokenPrice(MAINNET_AZTEC)).resolves.toEqual({ usdPerToken: USD, decimals: 18 });
  });

  it('describes each routed token for a startup log', async () => {
    const oracle = new RoutedPriceOracle(client, MAINNET_CHAIN_ID);
    for (const token of [MAINNET_AZTEC, MAINNET_WBTC, MAINNET_SUSDS, MAINNET_DAI]) {
      await expect(oracle.supports(token)).resolves.toBe(true);
    }
    expect(oracle.describe()).toEqual([
      `${addressKey(MAINNET_AZTEC)} priced with the Uniswap V4 pool ${MAINNET_AZTEC_POOL_ID}`,
      `${addressKey(MAINNET_WBTC)} priced with the Chainlink feed ${MAINNET_BTC_USD_FEED.address}`,
      // The router prices the asset of a vault share, too.
      `${addressKey(MAINNET_USDS)} priced as a USD token at one USD`,
      `${addressKey(MAINNET_SUSDS)} priced as an ERC-4626 share of ${MAINNET_USDS}, at the vault rate`,
      `${addressKey(MAINNET_DAI)} priced as a USD token at one USD`,
    ]);
  });
});
