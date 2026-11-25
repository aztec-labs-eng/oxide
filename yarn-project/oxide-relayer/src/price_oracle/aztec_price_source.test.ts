import { MAINNET_CHAIN_ID } from '@oxide/l1-contracts/deposit_tokens.js';

import { describe, expect, it } from '@jest/globals';

import { AztecPriceSource, MAINNET_AZTEC } from './aztec_price_source.js';
import { USD_DECIMALS } from './price_oracle.js';

const USD = 10n ** BigInt(USD_DECIMALS);
const SEPOLIA_CHAIN_ID = 11_155_111n;
/** AZTEC per ETH in the pool. Its `sqrtPriceX96` is the square root of it times 2**96. */
const AZTEC_PER_ETH = 10_000n;
const AZTEC_SQRT_PRICE_X96 = 100n * 2n ** 96n;

describe('AztecPriceSource', () => {
  const client: any = { readContract: () => Promise.resolve([AZTEC_SQRT_PRICE_X96, 0, 0, 0]) };
  const ethPrices = { getEthPrice: () => Promise.resolve(3_000n * USD) };

  it('prices AZTEC on mainnet at the pool price times the ETH/USD price', async () => {
    const source = new AztecPriceSource(client, MAINNET_CHAIN_ID, ethPrices);
    await expect(source.getTokenPrice(MAINNET_AZTEC)).resolves.toEqual({
      usdPerToken: (3_000n * USD) / AZTEC_PER_ETH,
      decimals: 18,
    });
  });

  it('supports no token off mainnet', async () => {
    const source = new AztecPriceSource(client, SEPOLIA_CHAIN_ID, ethPrices);
    await expect(source.supports(MAINNET_AZTEC)).resolves.toBe(false);
  });
});
