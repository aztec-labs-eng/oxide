import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';
import { DepositSubsidyManagerContract } from '@oxide/l1-contracts/deposit_subsidy_manager.js';
import { WithdrawalSubsidyManagerContract } from '@oxide/l1-contracts/withdrawal_subsidy_manager.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js';

function multiplierToBps(multiplier: number): bigint {
  return BigInt(Math.round(multiplier * 10_000));
}

/** Fail closed when profit-gated submission is enabled but no price feed is available to quote gas in token terms
 *  (GK-821): without one, only the identity placeholder oracle is left and its quotes are nonsense. */
export function assertProfitGateSupported(
  submissionEnabled: boolean,
  allowUnprofitable: boolean,
  hasPriceFeed: boolean,
  label: string,
): void {
  if (submissionEnabled && !allowUnprofitable && !hasPriceFeed) {
    throw new Error(
      `${label} submission needs a price oracle that quotes gas in token terms, but no ETH/USD price feed is ` +
        `available and only the identity placeholder is configured. Set --price-feed (OXIDE_RELAYER_PRICE_FEED), ` +
        `point the relayer at a subsidy manager that publishes one, or set OXIDE_RELAYER_ALLOW_UNPROFITABLE=true.`,
    );
  }
}

/**
 * Resolve the ETH/USD feed the relayer prices with: the explicit override, else the withdrawal subsidy manager's
 * `PRICE_FEED`, else the deposit subsidy manager's, else undefined (the identity placeholder). The on-chain reads
 * are best-effort — a manager that is unset, unreachable, or does not expose `PRICE_FEED` just falls through.
 */
export async function resolvePriceFeed(
  l1Client: ViemClient,
  sources: {
    priceFeed?: EthAddress;
    withdrawalSubsidyManager?: EthAddress;
    depositSubsidyManager?: EthAddress;
  },
): Promise<EthAddress | undefined> {
  if (sources.priceFeed) {
    return sources.priceFeed;
  }
  const reads: (() => Promise<EthAddress>)[] = [];
  if (sources.withdrawalSubsidyManager && !sources.withdrawalSubsidyManager.isZero()) {
    const manager = new WithdrawalSubsidyManagerContract(l1Client, sources.withdrawalSubsidyManager);
    reads.push(() => manager.priceFeed());
  }
  if (sources.depositSubsidyManager && !sources.depositSubsidyManager.isZero()) {
    const manager = new DepositSubsidyManagerContract(l1Client, sources.depositSubsidyManager);
    reads.push(() => manager.priceFeed());
  }
  for (const read of reads) {
    try {
      const feed = await read();
      if (!feed.isZero()) {
        return feed;
      }
    } catch {
      // Fall through to the next source.
    }
  }
  return undefined;
}

/**
 * Price oracle shared by deposit, withdrawal, and L1-operation profitability. With a feed it is Chainlink-backed
 * and quotes in USD scaled to 18 decimals (tokens assumed USD-pegged); without one it degrades to the identity
 * placeholder, kept for `allowUnprofitable` operation and tests — profit-gated submission against the placeholder
 * is refused at startup by {@link assertProfitGateSupported}.
 *
 * TODO(GK-894): relayer min-profit policy for L1-operation payout tokens, which are broadcaster-chosen; this
 * might need to only whitelist some tokens.
 */
export function createPriceOracle(
  l1Client: ViemClient,
  gasSafetyMultiplier: number,
  priceFeed?: EthAddress,
): PriceOracle {
  if (priceFeed) {
    return new ChainlinkPriceOracle(l1Client, { feed: priceFeed, gasSafetyMultiplier });
  }

  const gasBps = multiplierToBps(gasSafetyMultiplier);
  return {
    getGasCost: async (gas: bigint): Promise<bigint> => {
      const gasPrice = await l1Client.getGasPrice();
      return (gas * gasPrice * gasBps) / 10_000n;
    },
    getBaseFee: async (): Promise<bigint> => (await l1Client.getBlock()).baseFeePerGas ?? 0n,
    getNativeTokenPrice: (value: bigint): Promise<bigint> => Promise.resolve(value),
    getTokenPrice: (_token: EthAddress, value: bigint): Promise<bigint> => Promise.resolve(value),
    getTokenAmountForNative: (_token: EthAddress, nativeValue: bigint, _roundUp: boolean): Promise<bigint> =>
      Promise.resolve(nativeValue),
  };
}
