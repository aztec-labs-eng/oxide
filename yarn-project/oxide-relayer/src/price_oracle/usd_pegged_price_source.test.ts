import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID } from '@oxide/l1-contracts/deposit_tokens.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { USD_DECIMALS } from './price_oracle.js';
import { MAINNET_USDS, UsdPeggedPriceSource } from './usd_pegged_price_source.js';

const USD = 10n ** BigInt(USD_DECIMALS);
const SEPOLIA_CHAIN_ID = 11_155_111n;
const DAI = EthAddress.random();
const USDC = EthAddress.random();

interface FakeContract {
  decimals?: number;
}

describe('UsdPeggedPriceSource', () => {
  let contracts: Map<string, FakeContract>;
  let client: any;

  const set = (address: EthAddress, contract: FakeContract) => contracts.set(addressKey(address), contract);

  beforeEach(() => {
    contracts = new Map();
    client = {
      readContract: ({ address, functionName }: { address: string; functionName: string }) => {
        const contract = contracts.get(addressKey(address));
        if (!contract) {
          return Promise.reject(new Error(`no fake contract at ${address}`));
        }
        switch (functionName) {
          case 'decimals':
            return Promise.resolve(contract.decimals ?? 18);
          default:
            return Promise.reject(new Error(`unexpected call ${functionName}`));
        }
      },
    };
  });

  it('prices a USD token at one USD, with its own decimals', async () => {
    set(DAI, { decimals: 18 });
    set(USDC, { decimals: 6 });
    const source = new UsdPeggedPriceSource(client, SEPOLIA_CHAIN_ID);
    await expect(source.getTokenPrice(DAI)).resolves.toEqual({ usdPerToken: USD, decimals: 18 });
    await expect(source.getTokenPrice(USDC)).resolves.toEqual({ usdPerToken: USD, decimals: 6 });
  });

  it('supports every token off mainnet, and fails on an address that is not a token', async () => {
    set(DAI, { decimals: 18 });
    const source = new UsdPeggedPriceSource(client, SEPOLIA_CHAIN_ID);
    await expect(source.supports(DAI)).resolves.toBe(true);
    const notToken = EthAddress.random();
    await expect(source.supports(notToken)).rejects.toThrow(`no fake contract at ${notToken}`);
  });

  it('prices only the known USD tokens on mainnet', async () => {
    set(MAINNET_USDS, { decimals: 18 });
    set(DAI, { decimals: 18 });
    const source = new UsdPeggedPriceSource(client, MAINNET_CHAIN_ID);
    await expect(source.supports(MAINNET_USDS)).resolves.toBe(true);
    await expect(source.getTokenPrice(MAINNET_USDS)).resolves.toEqual({ usdPerToken: USD, decimals: 18 });
    await expect(source.supports(DAI)).resolves.toBe(false);
    await expect(source.getTokenPrice(DAI)).rejects.toThrow(
      `token ${DAI} has no price: it is not a known USD token on mainnet`,
    );
  });

  it('reads the decimals of a token only once', async () => {
    set(DAI, { decimals: 18 });
    const source = new UsdPeggedPriceSource(client, SEPOLIA_CHAIN_ID);
    await source.getTokenPrice(DAI);
    // A second read would see the 6 decimals.
    set(DAI, { decimals: 6 });
    await expect(source.getTokenPrice(DAI)).resolves.toEqual({ usdPerToken: USD, decimals: 18 });
  });
});
