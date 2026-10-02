import { EthAddress } from '@aztec/foundation/eth-address';

import { readUsdPerEth, weiToUSD } from '@oxide/oxide-client/eth_usd_price_feed.js';

import type { PublicClient } from 'viem';

/** The scale getter of a Chainlink AggregatorV3Interface feed. */
const FEED_DECIMALS_ABI = [
  {
    type: 'function',
    name: 'decimals',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
    stateMutability: 'view',
  },
] as const;

/** The price feed getter of the subsidy contracts. */
const PRICE_FEED_ABI = [
  {
    type: 'function',
    name: 'PRICE_FEED',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
    stateMutability: 'view',
  },
] as const;

export interface ChainlinkPriceOracleOptions {
  /** The ETH/USD feed to price with. Use the feed of the deployment's subsidy contracts; see {@link readSubsidyPriceFeed}. */
  feed: EthAddress;
}

/**
 * The ETH/USD feed that a subsidy contract prices with. The relayer prices with the same feed, so that its
 * profitability checks agree with the subsidy that the contracts pay.
 */
export async function readSubsidyPriceFeed(
  client: Pick<PublicClient, 'readContract'>,
  subsidy: EthAddress,
): Promise<EthAddress> {
  const feed = await client.readContract({
    address: subsidy.toString(),
    abi: PRICE_FEED_ABI,
    functionName: 'PRICE_FEED',
  });
  return EthAddress.fromString(feed);
}

/** Price oracle backed by a Chainlink ETH/USD feed. */
export class ChainlinkPriceOracle {
  /** The feed this oracle prices with. */
  public readonly feed: EthAddress;
  #feedDecimals: bigint | undefined;

  constructor(
    private readonly client: Pick<PublicClient, 'readContract' | 'getBlock'>,
    options: ChainlinkPriceOracleOptions,
  ) {
    this.feed = options.feed;
  }

  /** The USD value of `wei`, scaled to 18 decimals. Rounds up. Throws on a non-positive or stale feed answer. */
  async weiToUSD(wei: bigint): Promise<bigint> {
    const [usdPerEth, feedDecimals] = await Promise.all([
      readUsdPerEth(this.client, this.feed),
      this.#readFeedDecimals(),
    ]);
    return weiToUSD(wei, usdPerEth, feedDecimals);
  }

  /** The scale of the feed answer. The feed cannot change it, so the first read is kept. */
  async #readFeedDecimals(): Promise<bigint> {
    this.#feedDecimals ??= BigInt(
      await this.client.readContract({
        address: this.feed.toString(),
        abi: FEED_DECIMALS_ABI,
        functionName: 'decimals',
      }),
    );
    return this.#feedDecimals;
  }
}
