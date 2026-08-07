import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { DateProvider } from '@aztec/foundation/timer';

import { erc20Abi } from 'viem';

import { PriceOracle } from './price_oracle.js';

/** The read surface of a Chainlink AggregatorV3Interface feed, kept local so this file has no artifact imports. */
const AGGREGATOR_V3_READ_ABI = [
  {
    type: 'function',
    name: 'decimals',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
    stateMutability: 'view',
  },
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
  /** The ETH/USD AggregatorV3 feed the oracle prices the native token with. */
  feed: EthAddress;
  /** Max age of a feed answer before it is rejected as stale. Defaults to 1 hour, the on-chain `MAX_PRICE_AGE`. */
  maxPriceAgeMs?: number;
  /** Multiplier applied to the network gas price in `getGasCost`; same semantics as the identity oracle. */
  gasSafetyMultiplier?: number;
  /** Time source for the staleness check; defaults to wall-clock. Injectable for tests. */
  dateProvider?: DateProvider;
}

const DEFAULT_MAX_PRICE_AGE_MS = 60 * 60 * 1000;

/**
 * {@link PriceOracle} backed by a Chainlink ETH/USD feed.
 *
 * Quotes are in USD scaled to 18 decimals.
 */
export class ChainlinkPriceOracle implements PriceOracle {
  private readonly feed: EthAddress;
  private readonly maxPriceAgeMs: number;
  private readonly gasBps: bigint;
  private readonly dateProvider: DateProvider;
  private feedDecimals?: number;
  private readonly tokenDecimalsByAddress = new Map<string, number>();

  constructor(
    private readonly client: ViemClient,
    options: ChainlinkPriceOracleOptions,
  ) {
    this.feed = options.feed;
    this.maxPriceAgeMs = options.maxPriceAgeMs ?? DEFAULT_MAX_PRICE_AGE_MS;
    this.gasBps = BigInt(Math.round((options.gasSafetyMultiplier ?? 1) * 10_000));
    this.dateProvider = options.dateProvider ?? new DateProvider();
  }

  async getGasCost(gas: bigint): Promise<bigint> {
    const gasPrice = await this.client.getGasPrice();
    return (gas * gasPrice * this.gasBps) / 10_000n;
  }

  async getBaseFee(): Promise<bigint> {
    return (await this.client.getBlock()).baseFeePerGas ?? 0n;
  }

  async getNativeTokenPrice(value: bigint): Promise<bigint> {
    const [usdPerEth, feedDecimals] = await Promise.all([this.#readUsdPerEth(), this.#getFeedDecimals()]);
    // wei is already 18-decimal, so USD-18 = wei * usdPerEth / 10**feedDecimals.
    return (value * usdPerEth) / 10n ** BigInt(feedDecimals);
  }

  async getTokenPrice(token: EthAddress, value: bigint): Promise<bigint> {
    // The token is assumed USD-pegged, so its USD-18 value is a pure decimal rescale.
    const decimals = await this.#getTokenDecimals(token);
    return value * 10n ** BigInt(18 - decimals);
  }

  async getTokenAmountForNative(token: EthAddress, nativeValue: bigint, roundUp: boolean): Promise<bigint> {
    const [usdPerEth, feedDecimals, tokenDecimals] = await Promise.all([
      this.#readUsdPerEth(),
      this.#getFeedDecimals(),
      this.#getTokenDecimals(token),
    ]);
    const numerator = nativeValue * usdPerEth * 10n ** BigInt(tokenDecimals);
    const denominator = 10n ** BigInt(feedDecimals) * 10n ** 18n;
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

  async #getFeedDecimals(): Promise<number> {
    if (this.feedDecimals === undefined) {
      this.feedDecimals = await this.client.readContract({
        address: this.feed.toString(),
        abi: AGGREGATOR_V3_READ_ABI,
        functionName: 'decimals',
      });
    }
    return this.feedDecimals;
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
