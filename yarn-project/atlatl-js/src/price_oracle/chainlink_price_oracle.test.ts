import { EthAddress } from '@aztec/foundation/eth-address';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ChainlinkPriceOracle } from './chainlink_price_oracle.js';

const USD_PER_ETH = 3_000n * 10n ** 8n; // $3000 at the usual 8 feed decimals
const FEED_DECIMALS = 8;

describe('ChainlinkPriceOracle', () => {
  let feed: EthAddress;
  let token: EthAddress;
  let answer: bigint;
  let updatedAt: bigint;
  let tokenDecimals: number;
  let readContract: jest.Mock<(args: { address: string; functionName: string }) => Promise<unknown>>;
  let client: any;

  const makeOracle = (options: { maxPriceAgeMs?: number; gasSafetyMultiplier?: number } = {}) =>
    new ChainlinkPriceOracle(client, { feed, ...options });

  beforeEach(() => {
    feed = EthAddress.random();
    token = EthAddress.random();
    answer = USD_PER_ETH;
    updatedAt = BigInt(Math.floor(Date.now() / 1000));
    tokenDecimals = 6;
    readContract = jest.fn(({ address, functionName }: { address: string; functionName: string }) => {
      if (functionName === 'latestRoundData') {
        return Promise.resolve([1n, answer, 0n, updatedAt, 1n]);
      }
      if (functionName === 'decimals') {
        return Promise.resolve(address === feed.toString() ? FEED_DECIMALS : tokenDecimals);
      }
      throw new Error(`unexpected readContract ${functionName}`);
    });
    client = {
      readContract,
      getGasPrice: jest.fn(() => Promise.resolve(100n)),
      getBlock: jest.fn(() => Promise.resolve({ baseFeePerGas: 7n })),
    };
  });

  describe('getTokenAmountForNative', () => {
    it('converts wei to a 6-decimal token with the DepositSubsidyManager formula', async () => {
      // 1 ETH at $3000 is 3000 USD, i.e. 3000e6 of a 6-decimal USD-pegged token.
      await expect(makeOracle().getTokenAmountForNative(token, 10n ** 18n, false)).resolves.toBe(3_000n * 10n ** 6n);
    });

    it('converts wei to an 18-decimal token 1:1 with the USD-18 value', async () => {
      tokenDecimals = 18;
      await expect(makeOracle().getTokenAmountForNative(token, 10n ** 18n, false)).resolves.toBe(3_000n * 10n ** 18n);
    });

    it('rounds up exactly when asked to', async () => {
      // 1 wei is worth 3e-9 of a 6-decimal token unit: floor loses it, the ceiling keeps a full unit.
      await expect(makeOracle().getTokenAmountForNative(token, 1n, false)).resolves.toBe(0n);
      await expect(makeOracle().getTokenAmountForNative(token, 1n, true)).resolves.toBe(1n);
    });

    it('throws on a non-positive feed answer', async () => {
      answer = 0n;
      await expect(makeOracle().getTokenAmountForNative(token, 10n ** 18n, true)).rejects.toThrow(/refusing to price/);
      answer = -1n;
      await expect(makeOracle().getTokenAmountForNative(token, 10n ** 18n, true)).rejects.toThrow(/refusing to price/);
    });

    it('throws on an answer older than the max price age', async () => {
      updatedAt = BigInt(Math.floor(Date.now() / 1000) - 2 * 60 * 60); // 2h ago vs the 1h default
      await expect(makeOracle().getTokenAmountForNative(token, 10n ** 18n, true)).rejects.toThrow(/stale/);
    });

    it('accepts an answer just inside a custom max price age', async () => {
      updatedAt = BigInt(Math.floor(Date.now() / 1000) - 10);
      const oracle = makeOracle({ maxPriceAgeMs: 60_000 });
      await expect(oracle.getTokenAmountForNative(token, 10n ** 18n, false)).resolves.toBe(3_000n * 10n ** 6n);
    });
  });

  describe('getTokenPrice', () => {
    it('rescales a USD-pegged token amount to the USD-18 quote currency', async () => {
      await expect(makeOracle().getTokenPrice(token, 5n * 10n ** 6n)).resolves.toBe(5n * 10n ** 18n);
    });

    it('rejects a token with more than 18 decimals', async () => {
      tokenDecimals = 24;
      await expect(makeOracle().getTokenPrice(token, 1n)).rejects.toThrow(/18-decimal USD quote/);
    });
  });

  describe('getNativeTokenPrice', () => {
    it('converts wei to USD-18 through the feed answer', async () => {
      await expect(makeOracle().getNativeTokenPrice(10n ** 18n)).resolves.toBe(3_000n * 10n ** 18n);
    });

    it('keeps the per-unit price of one wei non-zero, as CachedUnitPriceOracle requires', async () => {
      await expect(makeOracle().getNativeTokenPrice(1n)).resolves.toBe(3_000n);
    });
  });

  describe('gas quotes', () => {
    it('prices gas at the network gas price scaled by the safety multiplier', async () => {
      await expect(makeOracle({ gasSafetyMultiplier: 1.2 }).getGasCost(1_000n)).resolves.toBe(120_000n);
    });

    it('returns the current basefee', async () => {
      await expect(makeOracle().getBaseFee()).resolves.toBe(7n);
    });
  });

  it('caches feed and token decimals forever', async () => {
    const oracle = makeOracle();
    await oracle.getTokenAmountForNative(token, 10n ** 18n, false);
    await oracle.getTokenAmountForNative(token, 2n * 10n ** 18n, false);

    const decimalsReads = readContract.mock.calls.filter(([args]) => (args as any).functionName === 'decimals');
    expect(decimalsReads).toHaveLength(2); // one for the feed, one for the token
  });
});
