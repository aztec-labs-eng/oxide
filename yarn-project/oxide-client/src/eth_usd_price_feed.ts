import { MULTI_CALL_3_ADDRESS } from '@aztec-labs/ethereum/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type PublicClient, multicall3Abi } from 'viem';

/** The read surface of a Chainlink AggregatorV3Interface feed. */
export const AGGREGATOR_V3_READ_ABI = [
  {
    type: 'function',
    name: 'latestRoundData',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'decimals',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
    stateMutability: 'view',
  },
] as const;

/**
 * Max age of a feed answer before it is rejected as stale: the 1h heartbeat of the feed plus 5 minutes for the round
 * to get on-chain. The same value as `EthUsdMinOutLib.MAX_PRICE_AGE`, which the subsidy contracts use. If this value
 * is smaller, the relayer refuses to price while the contracts accept the answer.
 */
export const ETH_USD_MAX_PRICE_AGE_SECONDS = 65n * 60n;

/**
 * The canonical Chainlink ETH/USD proxy per chain — the same table the shared-L1 deploy binds the subsidy
 * contracts to (infra/scripts/shared-l1.sh), so the oracle prices with the feed the subsidy contracts price with.
 */
export const ETH_USD_FEED_BY_CHAIN_ID: Readonly<Record<string, `0x${string}`>> = {
  '1': '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
  '11155111': '0x694AA1769357215DE4FAC081bf1f309aDC325306',
};

/** The decimals of every ETH/USD feed in {@link ETH_USD_FEED_BY_CHAIN_ID}. */
export const ETH_USD_FEED_DECIMALS = 8n;

/** The L1 client reads the feed needs. A viem public client satisfies it. */
export type ChainlinkFeedClient = Pick<PublicClient, 'multicall'>;

/** A chain without its own feed — a local devnet — prices with the mainnet address, where its tests put a stub. */
export function priceFeedForChainId(chainId: bigint): EthAddress {
  return EthAddress.fromString(ETH_USD_FEED_BY_CHAIN_ID[chainId.toString()] ?? ETH_USD_FEED_BY_CHAIN_ID['1']);
}

/** The USD value of `wei`, scaled to 18 decimals, at `usdPerEth` (a feed answer). Rounds up. */
export function weiToUSD(wei: bigint, usdPerEth: bigint): bigint {
  // wei is already 18-decimal, so USD-18 = wei * usdPerEth / 10**FEED_DECIMALS.
  const denominator = 10n ** ETH_USD_FEED_DECIMALS;
  return (wei * usdPerEth + denominator - 1n) / denominator;
}

/** The latest ETH/USD answer of `feed`, scaled by `10**ETH_USD_FEED_DECIMALS`. */
export async function readUsdPerEth(client: ChainlinkFeedClient, feed: EthAddress): Promise<bigint> {
  const { answer, decimals } = await readUsdFeedAnswer(client, feed, ETH_USD_MAX_PRICE_AGE_SECONDS);
  if (decimals !== ETH_USD_FEED_DECIMALS) {
    throw new Error(`price feed ${feed} answers with ${decimals} decimals, not ${ETH_USD_FEED_DECIMALS}`);
  }
  return answer;
}

/**
 * The latest answer of `feed` and its decimals. The answer is aged against the timestamp of the block it is read in.
 * Throws on a non-positive answer, or one older than `maxAgeSeconds`.
 */
export async function readUsdFeedAnswer(
  client: ChainlinkFeedClient,
  feed: EthAddress,
  maxAgeSeconds: bigint,
): Promise<{ answer: bigint; decimals: bigint }> {
  const address = feed.toString();
  const [[, answer, , updatedAt], decimals, l1Timestamp] = await client.multicall({
    contracts: [
      { address, abi: AGGREGATOR_V3_READ_ABI, functionName: 'latestRoundData' },
      { address, abi: AGGREGATOR_V3_READ_ABI, functionName: 'decimals' },
      { address: MULTI_CALL_3_ADDRESS, abi: multicall3Abi, functionName: 'getCurrentBlockTimestamp' },
    ],
    allowFailure: false,
    multicallAddress: MULTI_CALL_3_ADDRESS,
  });
  if (answer <= 0n) {
    throw new Error(`price feed ${feed} answered ${answer}; refusing to price with it`);
  }

  const ageSeconds = l1Timestamp - updatedAt;
  if (ageSeconds > maxAgeSeconds) {
    throw new Error(`price feed ${feed} is stale: answer is ${ageSeconds}s old, max age is ${maxAgeSeconds}s`);
  }
  return { answer, decimals: BigInt(decimals) };
}
