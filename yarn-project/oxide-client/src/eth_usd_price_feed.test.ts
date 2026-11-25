import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { beforeEach, describe, expect, it } from '@jest/globals';

import {
  type ChainlinkFeedClient,
  ETH_USD_FEED_DECIMALS,
  ETH_USD_MAX_PRICE_AGE_SECONDS,
  priceFeedForChainId,
  readUsdPerEth,
  weiToUSD,
} from './eth_usd_price_feed.js';

const USD_PER_ETH = 3_000n * 10n ** 8n;
const L1_TIMESTAMP = 1_700_000_000n;
const FEED = priceFeedForChainId(1n);

describe('weiToUSD', () => {
  it('converts wei to USD-18', () => {
    expect(weiToUSD(10n ** 18n, USD_PER_ETH)).toBe(3_000n * 10n ** 18n);
  });

  it('rounds a sub-unit remainder up', () => {
    expect(weiToUSD(1n, USD_PER_ETH + 1n)).toBe(3_001n);
  });

  it('returns 0 for 0 wei', () => {
    expect(weiToUSD(0n, USD_PER_ETH)).toBe(0n);
  });
});

describe('readUsdPerEth', () => {
  let answer: bigint;
  let updatedAt: bigint;
  let decimals: number;
  let readAddresses: string[];
  let client: ChainlinkFeedClient;

  beforeEach(() => {
    answer = USD_PER_ETH;
    updatedAt = L1_TIMESTAMP;
    decimals = Number(ETH_USD_FEED_DECIMALS);
    readAddresses = [];
    client = {
      multicall: (({ contracts: [round] }: { contracts: { address: string }[] }) => {
        readAddresses.push(round.address);
        return Promise.resolve([[1n, answer, 0n, updatedAt, 1n], decimals, L1_TIMESTAMP]);
      }) as ChainlinkFeedClient['multicall'],
    };
  });

  it('returns the answer of the given feed', async () => {
    await expect(readUsdPerEth(client, FEED)).resolves.toBe(USD_PER_ETH);
    expect(readAddresses).toEqual([FEED.toString()]);
  });

  it('throws when the feed does not answer with the ETH/USD feed decimals', async () => {
    decimals = 18;
    await expect(readUsdPerEth(client, FEED)).rejects.toThrow(
      `price feed ${FEED} answers with 18 decimals, not ${ETH_USD_FEED_DECIMALS}`,
    );
  });

  it('throws on a non-positive answer', async () => {
    answer = 0n;
    await expect(readUsdPerEth(client, FEED)).rejects.toThrow(/refusing to price/);
    answer = -1n;
    await expect(readUsdPerEth(client, FEED)).rejects.toThrow(/refusing to price/);
  });

  it('accepts an answer exactly at the max age and rejects an older one', async () => {
    updatedAt = L1_TIMESTAMP - ETH_USD_MAX_PRICE_AGE_SECONDS;
    await expect(readUsdPerEth(client, FEED)).resolves.toBe(USD_PER_ETH);
    updatedAt -= 1n;
    await expect(readUsdPerEth(client, FEED)).rejects.toThrow(/stale/);
  });

  it('accepts an answer just past the 1h heartbeat of the feed', async () => {
    updatedAt = L1_TIMESTAMP - 60n * 60n - 1n;
    await expect(readUsdPerEth(client, FEED)).resolves.toBe(USD_PER_ETH);
  });

  it('accepts an answer from a block after the one it ages against', async () => {
    updatedAt = L1_TIMESTAMP + 12n;
    await expect(readUsdPerEth(client, FEED)).resolves.toBe(USD_PER_ETH);
  });
});

describe('priceFeedForChainId', () => {
  it('resolves the canonical feed per chain', () => {
    expect(priceFeedForChainId(1n)).toEqual(EthAddress.fromString('0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419'));
    expect(priceFeedForChainId(11155111n)).toEqual(EthAddress.fromString('0x694AA1769357215DE4FAC081bf1f309aDC325306'));
  });

  it('falls back to the mainnet feed on a chain without its own', () => {
    expect(priceFeedForChainId(31337n)).toEqual(priceFeedForChainId(1n));
  });
});
