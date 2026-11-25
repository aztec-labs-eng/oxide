import { STATE_VIEW_ADDRESS, sqrtPriceX96ToEthPerFeeAssetE12 } from '@aztec-labs/ethereum/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_CHAIN_ID } from '@oxide/l1-contracts/deposit_tokens.js';

import type { PublicClient } from 'viem';

import type { PriceOracle, TokenPrice, TokenPriceSource } from './price_oracle.js';

export const MAINNET_AZTEC = EthAddress.fromString('0xA27EC0006e59f245217Ff08CD52A7E8b169E62D2');

/** The ETH/AZTEC Uniswap V4 pool that the validators price AZTEC with. */
export const MAINNET_AZTEC_POOL_ID = '0xce2899b16743cfd5a954d8122d5e07f410305b1aebee39fd73d9f3b9ebf10c2f';

/** Prices AZTEC at the latest spot price of its mainnet pool, with ETH priced by `ethPrices`. */
export class AztecPriceSource implements TokenPriceSource {
  private readonly aztec: EthAddress | undefined;

  constructor(
    private readonly client: Pick<PublicClient, 'readContract'>,
    chainId: bigint,
    private readonly ethPrices: Pick<PriceOracle, 'getEthPrice'>,
  ) {
    this.aztec = chainId === MAINNET_CHAIN_ID ? MAINNET_AZTEC : undefined;
  }

  supports(token: EthAddress): Promise<boolean> {
    return Promise.resolve(this.aztec?.equals(token) ?? false);
  }

  async getTokenPrice(token: EthAddress): Promise<TokenPrice> {
    if (!this.aztec?.equals(token)) {
      throw new Error(`token ${token} has no price: it is not AZTEC on mainnet`);
    }
    const [[sqrtPriceX96], ethPrice] = await Promise.all([
      this.client.readContract({
        address: STATE_VIEW_ADDRESS.toString(),
        abi: STATE_VIEW_GET_SLOT0_ABI,
        functionName: 'getSlot0',
        args: [MAINNET_AZTEC_POOL_ID],
      }),
      this.ethPrices.getEthPrice(),
    ]);
    const ethPerAztec = sqrtPriceX96ToEthPerFeeAssetE12(sqrtPriceX96);
    const usdPerToken = (ethPerAztec * ethPrice) / ETH_PER_AZTEC_SCALE;
    return { usdPerToken, decimals: 18 };
  }

  describe(): string {
    return `with the Uniswap V4 pool ${MAINNET_AZTEC_POOL_ID}`;
  }
}

const ETH_PER_AZTEC_SCALE = 10n ** 12n;

const STATE_VIEW_GET_SLOT0_ABI = [
  {
    type: 'function',
    name: 'getSlot0',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [
      { name: 'sqrtPriceX96', type: 'uint160' },
      { name: 'tick', type: 'int24' },
      { name: 'protocolFee', type: 'uint24' },
      { name: 'lpFee', type: 'uint24' },
    ],
    stateMutability: 'view',
  },
] as const;
