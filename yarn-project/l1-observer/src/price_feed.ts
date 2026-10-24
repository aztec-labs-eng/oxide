import { type Address, type PublicClient, parseAbi } from 'viem';

const MAX_PRICE_AGE_SECONDS = 3_600n;
const PRICE_FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function decimals() view returns (uint8)',
]);

export async function readTokenWeiPerEth(
  client: PublicClient,
  price: { feed: Address; tokenDecimals: number },
  nowSeconds: bigint,
): Promise<bigint> {
  const { feed, tokenDecimals } = price;
  const [[, answer, , updatedAt], feedDecimals] = await Promise.all([
    client.readContract({ address: feed, abi: PRICE_FEED_ABI, functionName: 'latestRoundData' }),
    client.readContract({ address: feed, abi: PRICE_FEED_ABI, functionName: 'decimals' }),
  ]);
  if (answer <= 0n || updatedAt > nowSeconds || nowSeconds - updatedAt > MAX_PRICE_AGE_SECONDS) {
    throw new Error(`the price feed ${feed} answer is not positive or is stale`);
  }
  return (answer * 10n ** BigInt(tokenDecimals)) / 10n ** BigInt(feedDecimals);
}
