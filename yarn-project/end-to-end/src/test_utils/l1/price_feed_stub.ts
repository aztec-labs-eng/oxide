import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MockV3AggregatorAbi, MockV3AggregatorBytecode } from '@oxide/l1-contracts';
import { priceFeedForChainId } from '@oxide/oxide-relayer/price_oracle/chainlink_price_oracle.js';

import { type Address, type Hex, numberToHex } from 'viem';

/** What {@link ChainlinkPriceOracle} assumes every ETH/USD feed answers with; the stub must match. */
export const FEED_DECIMALS = 8;

/** The feed answer for a price of `ethUsd` whole dollars per ETH, scaled by `10**FEED_DECIMALS`. */
export const feedAnswer = (ethUsd: bigint): bigint => ethUsd * 10n ** BigInt(FEED_DECIMALS);

/**
 * The one ETH/USD answer every suite runs against. Suites that assert on gas-priced amounts import it instead of
 * declaring their own, so the number the chain answers with and the number the assertion computes with cannot drift
 * apart.
 */
export const FEED_ANSWER = feedAnswer(2_000n);

/** The MockV3Aggregator slots its constructor writes: `feedDecimals` and `answer`. */
const CONSTRUCTOR_SLOTS = [0n, 1n];

/**
 * Put a working ETH/USD feed at the address the relayer prices this chain with, so a relayer run against the
 * suite's anvil finds one where it looks. A MockV3Aggregator is deployed normally and its runtime relocated,
 * since `anvil_setCode` installs code alone; the slots the constructor wrote are copied across with it. The
 * third slot (`updatedAtOverride`) stays zero, so the feed answers with `block.timestamp` and never reads as
 * stale.
 *
 * With `keepExisting`, a feed that is already at the address stays, and nothing is installed.
 *
 * Returns the feed address, for contracts that must be bound to the same feed as the relayer.
 */
export async function installPriceFeedStub(
  l1Client: ExtendedViemWalletClient,
  { keepExisting = false }: { keepExisting?: boolean } = {},
): Promise<EthAddress> {
  if (!l1Client.chain) {
    throw new Error('L1 client does not expose a chain, so the feed address cannot be resolved');
  }
  const feed = priceFeedForChainId(BigInt(l1Client.chain.id));
  const feedAddress = feed.toString() as Address;
  if (keepExisting && (await l1Client.getCode({ address: feedAddress }))) {
    return feed;
  }

  const { address } = await deployL1Contract(l1Client, MockV3AggregatorAbi, MockV3AggregatorBytecode, [
    FEED_DECIMALS,
    FEED_ANSWER,
  ]);
  const deployed = address.toString() as Address;

  const runtime = await l1Client.getCode({ address: deployed });
  await l1Client.request({ method: 'anvil_setCode' as any, params: [feedAddress, runtime] as any });
  for (const slot of CONSTRUCTOR_SLOTS) {
    const key = numberToHex(slot, { size: 32 });
    const value = await l1Client.getStorageAt({ address: deployed, slot: key });
    await l1Client.request({ method: 'anvil_setStorageAt' as any, params: [feedAddress, key, value as Hex] as any });
  }

  return feed;
}
