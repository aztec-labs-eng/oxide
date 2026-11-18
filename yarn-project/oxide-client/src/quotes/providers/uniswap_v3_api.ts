import type { Address } from 'viem';

import { ETHEREUM_CHAIN_ID } from '../types.js';
import { fetchWithTimeout } from '../utils.js';

export type UniswapApiOptions = {
  apiKey: string;
  baseUrl?: string;
};

export type UniswapApiHop = {
  type: string;
  tokenIn: { address: Address };
  tokenOut: { address: Address };
  /** The `uint24` fee tier. */
  fee: string;
};

/** V3 pools only, since the adapter runs only those. */
export async function fetchUniswapV3Route(
  request: { tokenIn: Address; tokenOut: Address; amount: bigint; swapper: Address },
  options: UniswapApiOptions,
): Promise<{ route: UniswapApiHop[][]; expectedOut: bigint }> {
  const response = await fetchWithTimeout(`${options.baseUrl ?? UNISWAP_API_URL}/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': options.apiKey },
    body: JSON.stringify({
      type: 'EXACT_INPUT',
      amount: String(request.amount),
      tokenInChainId: ETHEREUM_CHAIN_ID,
      tokenOutChainId: ETHEREUM_CHAIN_ID,
      tokenIn: request.tokenIn,
      tokenOut: request.tokenOut,
      swapper: request.swapper,
      protocols: ['V3'],
      routingPreference: 'BEST_PRICE',
    }),
  });
  if (!response.ok) {
    const { detail }: { detail?: string } = await response.json().catch(() => ({}));
    throw new Error(`Uniswap quote returned ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const body: {
    routing: string;
    quote: { output: { amount: string }; route: UniswapApiHop[][] };
  } = await response.json();
  if (body.routing !== 'CLASSIC') {
    throw new Error(`Uniswap quoted a ${body.routing} swap, not a swap on pools`);
  }
  return { route: body.quote.route, expectedOut: BigInt(body.quote.output.amount) };
}

const UNISWAP_API_URL = 'https://trade-api.gateway.uniswap.org/v1';
