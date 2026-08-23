import { describe, expect, it } from '@jest/globals';

import {
  parseLiquidityTokens,
  requiredUniswapPoolAction,
  uniswapPoolId,
  uniswapPoolKey,
} from './uniswap_pool_config.js';

const TOKEN = '0x2222222222222222222222222222222222222222';
const FEE_ASSET = '0x1111111111111111111111111111111111111111';

describe('Uniswap pool identity', () => {
  it('sorts the currencies and includes the funder route constants', () => {
    expect(uniswapPoolKey(TOKEN, FEE_ASSET)).toEqual([
      FEE_ASSET,
      TOKEN,
      2500,
      25,
      '0x0000000000000000000000000000000000000000',
    ]);
  });

  it('is independent of which currency the caller names first', () => {
    expect(uniswapPoolId(uniswapPoolKey(TOKEN, FEE_ASSET))).toBe(
      uniswapPoolId(uniswapPoolKey(FEE_ASSET, TOKEN)),
    );
  });
});

describe('Uniswap pool convergence', () => {
  it('initializes and seeds a fresh pool', () => {
    expect(requiredUniswapPoolAction(true, 0n)).toBe('initialize-and-seed');
  });

  it('adds liquidity when somebody initialized an empty pool', () => {
    expect(requiredUniswapPoolAction(false, 0n)).toBe('seed-liquidity');
  });

  it('does no work on version redeploy once active liquidity exists', () => {
    expect(requiredUniswapPoolAction(false, 1n)).toBe('none');
  });

  it('accepts only a positive whole-token liquidity amount', () => {
    expect(parseLiquidityTokens(undefined)).toBe(500n);
    expect(parseLiquidityTokens('750')).toBe(750n);
    expect(() => parseLiquidityTokens('0')).toThrow(/positive whole-token/);
    expect(() => parseLiquidityTokens('1.5')).toThrow(/positive whole-token/);
  });
});
