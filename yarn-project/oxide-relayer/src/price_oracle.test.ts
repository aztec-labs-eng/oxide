import { EthAddress } from '@aztec/foundation/eth-address';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js';
import { describe, expect, it, jest } from '@jest/globals';

import { assertProfitGateSupported, createPriceOracle, resolvePriceFeed } from './price_oracle.js';

// GK-821: profit-gated submission must fail closed while no real price feed is available.
describe('assertProfitGateSupported (GK-821)', () => {
  it('refuses profit-gated submission when no price feed is available', () => {
    expect(() => assertProfitGateSupported(true, false, false, 'Deposit sweep')).toThrow(/price feed/);
  });

  it('names the escape hatches (price feed and allow-unprofitable) in the error', () => {
    expect(() => assertProfitGateSupported(true, false, false, 'L1 operation')).toThrow(/PRICE_FEED/);
    expect(() => assertProfitGateSupported(true, false, false, 'L1 operation')).toThrow(/ALLOW_UNPROFITABLE/i);
  });

  it('permits profit-gated submission once a price feed is available', () => {
    expect(() => assertProfitGateSupported(true, false, true, 'Withdrawal batch')).not.toThrow();
  });

  it('permits the explicit allow-unprofitable override', () => {
    expect(() => assertProfitGateSupported(true, true, false, 'Deposit sweep')).not.toThrow();
  });

  it('is a no-op when the submission mode is disabled', () => {
    expect(() => assertProfitGateSupported(false, false, false, 'Deposit sweep')).not.toThrow();
  });
});

describe('createPriceOracle', () => {
  it('builds the Chainlink oracle when a feed is set', () => {
    const oracle = createPriceOracle({} as any, 1.2, EthAddress.random());
    expect(oracle).toBeInstanceOf(ChainlinkPriceOracle);
  });

  it('falls back to the identity placeholder without a feed', async () => {
    const oracle = createPriceOracle({} as any, 1.2);
    expect(oracle).not.toBeInstanceOf(ChainlinkPriceOracle);
    await expect(oracle.getTokenAmountForNative(EthAddress.random(), 5n, true)).resolves.toBe(5n);
  });
});

describe('resolvePriceFeed', () => {
  const feed = EthAddress.random();
  const withdrawalManager = EthAddress.random();
  const depositManager = EthAddress.random();

  const clientAnswering = (byAddress: Record<string, EthAddress | Error>) =>
    ({
      readContract: jest.fn(({ address, functionName }: { address: string; functionName: string }) => {
        expect(functionName).toBe('PRICE_FEED');
        const answer = byAddress[address.toLowerCase()];
        if (answer === undefined || answer instanceof Error) {
          return Promise.reject(answer ?? new Error('execution reverted'));
        }
        return Promise.resolve(answer.toString());
      }),
    }) as any;

  it('prefers the explicit feed without any on-chain read', async () => {
    const client = clientAnswering({});
    await expect(
      resolvePriceFeed(client, { priceFeed: feed, withdrawalSubsidyManager: withdrawalManager }),
    ).resolves.toEqual(feed);
    expect(client.readContract).not.toHaveBeenCalled();
  });

  it('reads the withdrawal subsidy manager feed first', async () => {
    const client = clientAnswering({ [withdrawalManager.toString()]: feed });
    await expect(
      resolvePriceFeed(client, {
        withdrawalSubsidyManager: withdrawalManager,
        depositSubsidyManager: depositManager,
      }),
    ).resolves.toEqual(feed);
    expect(client.readContract).toHaveBeenCalledTimes(1);
  });

  it('falls through to the deposit subsidy manager when the withdrawal manager read reverts', async () => {
    const client = clientAnswering({ [depositManager.toString()]: feed });
    await expect(
      resolvePriceFeed(client, {
        withdrawalSubsidyManager: withdrawalManager,
        depositSubsidyManager: depositManager,
      }),
    ).resolves.toEqual(feed);
  });

  it('skips unset and zero-address managers without a read', async () => {
    const client = clientAnswering({});
    await expect(
      resolvePriceFeed(client, { withdrawalSubsidyManager: EthAddress.ZERO, depositSubsidyManager: undefined }),
    ).resolves.toBeUndefined();
    expect(client.readContract).not.toHaveBeenCalled();
  });

  it('treats a zero-address feed answer as absent', async () => {
    const client = clientAnswering({
      [withdrawalManager.toString()]: EthAddress.ZERO,
      [depositManager.toString()]: feed,
    });
    await expect(
      resolvePriceFeed(client, {
        withdrawalSubsidyManager: withdrawalManager,
        depositSubsidyManager: depositManager,
      }),
    ).resolves.toEqual(feed);
  });

  it('resolves to undefined when every source fails', async () => {
    const client = clientAnswering({});
    await expect(
      resolvePriceFeed(client, {
        withdrawalSubsidyManager: withdrawalManager,
        depositSubsidyManager: depositManager,
      }),
    ).resolves.toBeUndefined();
  });
});
