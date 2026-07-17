import { EthAddress } from '@aztec/foundation/eth-address';
import { DateProvider } from '@aztec/foundation/timer';

import { PriceOracle } from './price_oracle.js';

export interface CachedUnitPriceOracleOptions {
  gasCostTtlMs: number;
  nativeTokenPriceTtlMs: number;
  tokenPriceTtlMs: number;
  /** Time source; defaults to wall-clock. Injectable so the cache windows can be driven in tests. */
  dateProvider?: DateProvider;
}

/**
 * Wraps a {@link PriceOracle}, caching the per-unit price each underlying call returns and scaling it
 * by the requested amount.
 */
export class CachedUnitPriceOracle implements PriceOracle {
  private readonly dateProvider: DateProvider;
  private readonly gasCost: CachedUnitPrice;
  private readonly baseFee: CachedUnitPrice;
  private readonly nativeTokenPrice: CachedUnitPrice;
  private readonly tokenPrices = new Map<string, CachedUnitPrice>();

  constructor(
    private readonly oracle: PriceOracle,
    private readonly options: CachedUnitPriceOracleOptions,
  ) {
    this.dateProvider = options.dateProvider ?? new DateProvider();
    this.gasCost = new CachedUnitPrice(options.gasCostTtlMs, this.dateProvider, () => this.oracle.getGasCost(1n));
    // Basefee moves per block like gas cost, so it shares the gas-cost TTL.
    this.baseFee = new CachedUnitPrice(options.gasCostTtlMs, this.dateProvider, () => this.oracle.getBaseFee());
    this.nativeTokenPrice = new CachedUnitPrice(options.nativeTokenPriceTtlMs, this.dateProvider, () =>
      this.oracle.getNativeTokenPrice(1n),
    );
  }

  async getGasCost(gas: bigint): Promise<bigint> {
    return (await this.gasCost.get()) * gas;
  }

  getBaseFee(): Promise<bigint> {
    return this.baseFee.get();
  }

  async getNativeTokenPrice(value: bigint): Promise<bigint> {
    return (await this.nativeTokenPrice.get()) * value;
  }

  async getTokenPrice(token: EthAddress, value: bigint): Promise<bigint> {
    return (await this.unitTokenPrice(token).get()) * value;
  }

  /** Derived from the two cached unit prices. */
  async getTokenAmountForNative(token: EthAddress, nativeValue: bigint, roundUp: boolean): Promise<bigint> {
    const unitTokenPrice = await this.unitTokenPrice(token).get();
    if (unitTokenPrice === 0n) {
      throw new Error(`oracle prices token ${token.toString()} at zero; cannot quote a native value in it`);
    }
    const nativeQuote = (await this.nativeTokenPrice.get()) * nativeValue;
    return roundUp ? (nativeQuote + unitTokenPrice - 1n) / unitTokenPrice : nativeQuote / unitTokenPrice;
  }

  /** One cache per token, since each token has its own unit price. */
  private unitTokenPrice(token: EthAddress): CachedUnitPrice {
    const key = token.toString();
    let cached = this.tokenPrices.get(key);
    if (!cached) {
      cached = new CachedUnitPrice(this.options.tokenPriceTtlMs, this.dateProvider, () =>
        this.oracle.getTokenPrice(token, 1n),
      );
      this.tokenPrices.set(key, cached);
    }
    return cached;
  }
}

class CachedUnitPrice {
  private value?: bigint;
  private expiresAt = 0;
  private inFlight?: Promise<bigint>;

  constructor(
    private readonly ttlMs: number,
    private readonly dateProvider: DateProvider,
    private readonly fetch: () => Promise<bigint>,
  ) {}

  get(): Promise<bigint> {
    if (this.value !== undefined && this.dateProvider.now() < this.expiresAt) {
      return Promise.resolve(this.value);
    }
    // Expired or never fetched: refetch once, and let any concurrent callers await the same fetch.
    if (!this.inFlight) {
      this.inFlight = this.fetch()
        .then(value => {
          this.value = value;
          this.expiresAt = this.dateProvider.now() + this.ttlMs;
          return value;
        })
        .finally(() => {
          this.inFlight = undefined;
        });
    }
    return this.inFlight;
  }
}
