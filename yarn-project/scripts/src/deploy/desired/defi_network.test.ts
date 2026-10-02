import { describe, expect, it } from '@jest/globals';

import { assertEnvMatchesDefiNetwork, depositTokensOf, fpcFunderRoute, readDefiNetwork } from './defi_network.js';
import type { DesiredEnvironment } from './spec.js';

const specWith = (token: string, defiNetwork?: string) =>
  ({ l1: { token: { address: token }, ...(defiNetwork ? { defiNetwork } : {}) } }) as unknown as DesiredEnvironment;

describe('readDefiNetwork', () => {
  it.each(['mainnet', 'sepolia'])('reads the %s file', network => {
    const defi = readDefiNetwork(network);
    expect(defi.tokens.dai).toMatch(/^0x[0-9a-f]{40}$/);
    expect(defi.curve.threePool).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('gives the canonical mainnet contracts', () => {
    const mainnet = readDefiNetwork('mainnet');
    expect(mainnet.tokens.dai).toBe('0x6b175474e89094c44da98b954eedeac495271d0f');
    expect(mainnet.curve.threePool).toBe('0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7');
    expect(mainnet.ethUsdFeed).toBe('0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419');
  });

  it('refuses a network without a file', () => {
    expect(() => readDefiNetwork('no-such-network')).toThrow(/no-such-network\.json/);
  });
});

describe('depositTokensOf', () => {
  const token = '0x00000000000000000000000000000000000000aa';

  it('gives only the portal token to an env without a DeFi network', () => {
    expect(depositTokensOf(specWith(token))).toEqual([token]);
  });

  it('adds the USDC and USDT of the DeFi network', () => {
    const mainnet = readDefiNetwork('mainnet');
    expect(depositTokensOf(specWith(token, 'mainnet'))).toEqual([token, mainnet.tokens.usdc, mainnet.tokens.usdt]);
  });
});

describe('assertEnvMatchesDefiNetwork', () => {
  const mainnet = readDefiNetwork('mainnet');
  const matching = {
    network: 'mainnet',
    token: mainnet.tokens.dai,
    priceFeed: mainnet.ethUsdFeed,
    feeAsset: mainnet.uniswap.v4.ethFeeAssetPool.feeAsset,
  };

  it('accepts inputs that are the network contracts, in any address case', () => {
    expect(() => assertEnvMatchesDefiNetwork(mainnet, matching)).not.toThrow();
    expect(() =>
      assertEnvMatchesDefiNetwork(mainnet, { ...matching, token: `0x${mainnet.tokens.dai.slice(2).toUpperCase()}` }),
    ).not.toThrow();
  });

  it.each([
    ['token', 'tokens.dai'],
    ['priceFeed', 'ethUsdFeed'],
    ['feeAsset', 'uniswap.v4.ethFeeAssetPool.feeAsset'],
  ] as const)('refuses another %s', (input, field) => {
    expect(() =>
      assertEnvMatchesDefiNetwork(mainnet, { ...matching, [input]: '0x00000000000000000000000000000000000000bb' }),
    ).toThrow(`DeFi network mainnet: ${field} is`);
  });
});

describe('fpcFunderRoute', () => {
  it('takes the route of FPCFunderDAI from the network', () => {
    const mainnet = readDefiNetwork('mainnet');
    expect(fpcFunderRoute(mainnet)).toEqual({
      threePool: mainnet.curve.threePool,
      universalRouter: mainnet.uniswap.universalRouter,
      weth: mainnet.tokens.weth,
      usdcWethPoolFee: 500,
      feeAssetEthPoolFee: 500,
      feeAssetEthPoolTickSpacing: 10,
      feeAssetEthPoolHooks: mainnet.uniswap.v4.ethFeeAssetPool.hooks,
    });
  });
});
