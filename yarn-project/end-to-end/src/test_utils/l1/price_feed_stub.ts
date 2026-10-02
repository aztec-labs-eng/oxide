import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { MockV3AggregatorAbi, MockV3AggregatorBytecode } from '@oxide/l1-contracts';

/** The decimals of the stub answer, the same as the Chainlink ETH/USD feed. */
export const FEED_DECIMALS = 8;

/** The feed answer for a price of `ethUsd` whole dollars per ETH, scaled by `10**FEED_DECIMALS`. */
export const feedAnswer = (ethUsd: bigint): bigint => ethUsd * 10n ** BigInt(FEED_DECIMALS);

/**
 * The one ETH/USD answer every suite runs against. Suites that assert on gas-priced amounts import it instead of
 * declaring their own, so the number the chain answers with and the number the assertion computes with cannot drift
 * apart.
 */
export const FEED_ANSWER = feedAnswer(2_000n);

/**
 * Deploy the ETH/USD feed that the suite's subsidy contracts price with. A relayer reads the feed from the
 * withdrawal subsidy of its deployment, so the feed can have any address. The feed answers with `block.timestamp` as
 * its update time, so its answer is never stale.
 */
export async function installPriceFeedStub(l1Client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(l1Client, MockV3AggregatorAbi, MockV3AggregatorBytecode, [
    FEED_DECIMALS,
    FEED_ANSWER,
  ]);
  return address;
}
