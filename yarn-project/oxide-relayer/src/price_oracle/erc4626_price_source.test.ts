import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID, MAINNET_USDC } from '@oxide/l1-contracts/deposit_tokens.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { Erc4626PriceSource, MAINNET_STEAKUSDC, MAINNET_SUSDS } from './erc4626_price_source.js';
import { type TokenPrice, type TokenPriceSource, USD_DECIMALS } from './price_oracle.js';
import { MAINNET_USDS } from './usd_pegged_price_source.js';

const USD = 10n ** BigInt(USD_DECIMALS);
const SEPOLIA_CHAIN_ID = 11_155_111n;

describe('Erc4626PriceSource', () => {
  /** Assets per whole share of each vault. */
  let assetsPerShare: Map<string, bigint>;
  /** The price of each asset that `assetPrices` prices. */
  let assetPrices: Map<string, TokenPrice>;
  let client: any;
  let assetSource: TokenPriceSource;

  beforeEach(() => {
    assetsPerShare = new Map([
      [addressKey(MAINNET_SUSDS), 105n * 10n ** 16n],
      [addressKey(MAINNET_STEAKUSDC), 2n * 10n ** 6n],
    ]);
    assetPrices = new Map([
      [addressKey(MAINNET_USDS), { usdPerToken: USD, decimals: 18 }],
      [addressKey(MAINNET_USDC), { usdPerToken: USD, decimals: 6 }],
    ]);
    client = {
      readContract: ({ address, functionName }: { address: string; functionName: string }) =>
        functionName === 'decimals'
          ? Promise.resolve(18)
          : Promise.resolve(assetsPerShare.get(addressKey(EthAddress.fromString(address)))!),
    };
    assetSource = {
      supports: token => Promise.resolve(assetPrices.has(addressKey(token))),
      getTokenPrice: token => Promise.resolve(assetPrices.get(addressKey(token))!),
    };
  });

  it('prices a vault share at its live rate', async () => {
    const source = new Erc4626PriceSource(client, MAINNET_CHAIN_ID, assetSource);
    await expect(source.supports(MAINNET_SUSDS)).resolves.toBe(true);
    await expect(source.getTokenPrice(MAINNET_SUSDS)).resolves.toEqual({
      usdPerToken: 105n * 10n ** 16n,
      decimals: 18,
    });

    // The rate is read on every price, so yield shows up at once.
    assetsPerShare.set(addressKey(MAINNET_SUSDS), 106n * 10n ** 16n);
    await expect(source.getTokenPrice(MAINNET_SUSDS)).resolves.toEqual({
      usdPerToken: 106n * 10n ** 16n,
      decimals: 18,
    });
  });

  it('prices the assets of a vault share at the price and decimals of the asset', async () => {
    assetPrices.set(addressKey(MAINNET_USDC), { usdPerToken: 2n * USD, decimals: 6 });
    const source = new Erc4626PriceSource(client, MAINNET_CHAIN_ID, assetSource);
    // One share is two whole USDC, at two USD each.
    await expect(source.getTokenPrice(MAINNET_STEAKUSDC)).resolves.toEqual({ usdPerToken: 4n * USD, decimals: 18 });
  });

  it('does not support a vault share whose asset has no price', async () => {
    assetPrices.delete(addressKey(MAINNET_USDS));
    const source = new Erc4626PriceSource(client, MAINNET_CHAIN_ID, assetSource);
    await expect(source.supports(MAINNET_SUSDS)).resolves.toBe(false);
  });

  it('supports only the known vaults, and only on mainnet', async () => {
    const mainnet = new Erc4626PriceSource(client, MAINNET_CHAIN_ID, assetSource);
    await expect(mainnet.supports(EthAddress.random())).resolves.toBe(false);
    const sepolia = new Erc4626PriceSource(client, SEPOLIA_CHAIN_ID, assetSource);
    await expect(sepolia.supports(MAINNET_SUSDS)).resolves.toBe(false);
    await expect(sepolia.getTokenPrice(MAINNET_SUSDS)).rejects.toThrow(
      `token ${MAINNET_SUSDS} has no price: it is not a known ERC-4626 share`,
    );
  });
});
