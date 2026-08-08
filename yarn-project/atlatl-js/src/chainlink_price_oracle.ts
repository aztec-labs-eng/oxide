import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { DateProvider } from '@aztec/foundation/timer';

import { erc20Abi } from 'viem';

/** The read surface of a Chainlink AggregatorV3Interface feed, kept local so this file has no artifact imports. */
const AGGREGATOR_V3_READ_ABI = [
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
] as const;

export interface ChainlinkPriceOracleOptions {
  /** The L1 chain to price on; picks the ETH/USD feed out of {@link priceFeedForChainId}. */
  chainId: bigint;
  /** Max age of a feed answer before it is rejected as stale. Defaults to 1 hour, the on-chain `MAX_PRICE_AGE`. */
  maxPriceAgeMs?: number;
  /** Multiplier applied to the network gas price in `getGasCost`, as headroom against gas-price movement. */
  gasSafetyMultiplier?: number;
  /** Time source for the staleness check; defaults to wall-clock. Injectable for tests. */
  dateProvider?: DateProvider;
}

const DEFAULT_MAX_PRICE_AGE_MS = 60 * 60 * 1000;

/**
 * The canonical Chainlink ETH/USD proxy per chain — the same table the shared-L1 deploy binds the subsidy
 * managers to (infra/scripts/shared-l1.sh), so the oracle prices with the feed the managers price with.
 */
const FEED_BY_CHAIN_ID: Record<string, string> = {
  '1': '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
  '11155111': '0x694AA1769357215DE4FAC081bf1f309aDC325306',
};

/** Every ETH/USD feed in {@link FEED_BY_CHAIN_ID} answers with 8 decimals, so the scale is not read on-chain. */
const FEED_DECIMALS = 8n;

/** A chain without its own feed — a local devnet — prices with the mainnet address, where its tests put a stub. */
export function priceFeedForChainId(chainId: bigint): EthAddress {
  return EthAddress.fromString(FEED_BY_CHAIN_ID[chainId.toString()] ?? FEED_BY_CHAIN_ID['1']);
}

/**
 * Price oracle backed by a Chainlink ETH/USD feed.
 *
 * Quotes are in USD scaled to 18 decimals.
 */
export class ChainlinkPriceOracle {
  /** The feed this oracle prices with, resolved from the chain id. */
  public readonly feed: EthAddress;
  private readonly maxPriceAgeMs: number;
  private readonly gasBps: bigint;
  private readonly dateProvider: DateProvider;
  private readonly tokenDecimalsByAddress = new Map<string, number>();

  constructor(
    private readonly client: ViemClient,
    options: ChainlinkPriceOracleOptions,
  ) {
    this.feed = priceFeedForChainId(options.chainId);
    this.maxPriceAgeMs = options.maxPriceAgeMs ?? DEFAULT_MAX_PRICE_AGE_MS;
    this.gasBps = BigInt(Math.round((options.gasSafetyMultiplier ?? 1) * 10_000));
    this.dateProvider = options.dateProvider ?? new DateProvider();
  }

  async getGasCost(gas: bigint): Promise<bigint> {
    const gasPrice = await this.client.getGasPrice();
    return (gas * gasPrice * this.gasBps) / 10_000n;
  }

  async getNativeTokenPrice(value: bigint): Promise<bigint> {
    const usdPerEth = await this.#readUsdPerEth();
    // wei is already 18-decimal, so USD-18 = wei * usdPerEth / 10**FEED_DECIMALS.
    return (value * usdPerEth) / 10n ** FEED_DECIMALS;
  }

  async getTokenPrice(token: EthAddress, value: bigint): Promise<bigint> {
    // The token is assumed USD-pegged, so its USD-18 value is a pure decimal rescale.
    const decimals = await this.#getTokenDecimals(token);
    return value * 10n ** BigInt(18 - decimals);
  }

  async getTokenAmountForNative(token: EthAddress, nativeValue: bigint, roundUp: boolean): Promise<bigint> {
    const [usdPerEth, tokenDecimals] = await Promise.all([this.#readUsdPerEth(), this.#getTokenDecimals(token)]);
    const numerator = nativeValue * usdPerEth * 10n ** BigInt(tokenDecimals);
    const denominator = 10n ** FEED_DECIMALS * 10n ** 18n;
    return roundUp ? (numerator + denominator - 1n) / denominator : numerator / denominator;
  }

  /** The latest ETH/USD answer, scaled by `10**feedDecimals`. Throws on a non-positive or stale answer. */
  async #readUsdPerEth(): Promise<bigint> {
    const [, answer, , updatedAt] = await this.client.readContract({
      address: this.feed.toString(),
      abi: AGGREGATOR_V3_READ_ABI,
      functionName: 'latestRoundData',
    });
    if (answer <= 0n) {
      throw new Error(`price feed ${this.feed} answered ${answer}; refusing to price with it`);
    }
    const ageMs = this.dateProvider.now() - Number(updatedAt) * 1000;
    if (ageMs > this.maxPriceAgeMs) {
      throw new Error(
        `price feed ${this.feed} is stale: answer is ${Math.round(ageMs / 1000)}s old, max age is ` +
          `${this.maxPriceAgeMs / 1000}s`,
      );
    }
    return answer;
  }

  async #getTokenDecimals(token: EthAddress): Promise<number> {
    const key = token.toString();
    let decimals = this.tokenDecimalsByAddress.get(key);
    if (decimals === undefined) {
      decimals = await this.client.readContract({ address: key, abi: erc20Abi, functionName: 'decimals' });
      if (decimals > 18) {
        throw new Error(`token ${key} has ${decimals} decimals; cannot express it in the 18-decimal USD quote`);
      }
      this.tokenDecimalsByAddress.set(key, decimals);
    }
    return decimals;
  }
}
