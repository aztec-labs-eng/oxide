import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID, MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';

import type { PublicClient } from 'viem';

import { type TokenPrice, type TokenPriceSource, USD_DECIMALS } from './price_oracle.js';
import { TokenDecimalsCache } from './token_decimals_cache.js';

export const MAINNET_USDS = EthAddress.fromString('0xdC035D45d973E3EC169d2276DDab16f1e407384F');

/**
 * Prices each USD token at one USD. Off mainnet, we assume every token is a USD token.
 *
 * TODO(leila): the price feed follow-up replaces it with an oracle that prices each token with a feed.
 */
export class UsdPeggedPriceSource implements TokenPriceSource {
  private readonly decimals: TokenDecimalsCache;

  constructor(
    client: Pick<PublicClient, 'readContract'>,
    private readonly chainId: bigint,
  ) {
    this.decimals = new TokenDecimalsCache(client);
  }

  async supports(token: EthAddress): Promise<boolean> {
    if (this.chainId === MAINNET_CHAIN_ID) {
      return MAINNET_USD_TOKENS.some(usdToken => usdToken.equals(token));
    }
    // Reads the decimals, so an address that is not a token fails when it is added, not on its first quote.
    await this.decimals.of(token);
    return true;
  }

  async getTokenPrice(token: EthAddress): Promise<TokenPrice> {
    const supported = await this.supports(token);
    if (!supported) {
      throw new Error(`token ${token} has no price: it is not a known USD token on mainnet`);
    }
    const decimals = await this.decimals.of(token);
    return { usdPerToken: ONE_USD, decimals };
  }

  describe(): string {
    return 'as a USD token at one USD';
  }
}

const MAINNET_USD_TOKENS = [MAINNET_DAI, MAINNET_USDC, MAINNET_USDT, MAINNET_USDS];

const ONE_USD = 10n ** BigInt(USD_DECIMALS);
