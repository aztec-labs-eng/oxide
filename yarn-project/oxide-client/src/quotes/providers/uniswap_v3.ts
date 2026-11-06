import { ETH, type Step, type UniswapV3Path, type uniswapV3Steps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, getAddress, isAddressEqual } from 'viem';

import { apiFetch, nowSeconds, statusReason } from '../api.js';
import { assertSlippage, lessSlippage } from '../slippage.js';
import { ETHEREUM_CHAIN_ID, type Quote, QuoteError, type SwapProvider, type SwapStepOptions } from '../types.js';

export type UniswapApiOptions = {
  apiKey: string;
  /** Default `https://trade-api.gateway.uniswap.org/v1`. */
  baseUrl?: string;
};

export type UniswapV3ProviderConfig = {
  api: UniswapApiOptions;
  steps: ReturnType<typeof uniswapV3Steps>;
};

export type UniswapV3Request<From extends Address = Address, To extends Address = Address> = {
  from: From;
  to: To;
  amount: bigint;
  maxSlippageBps: number;
};

export type UniswapV3Quote<From extends Address = Address, To extends Address = Address> = Quote & {
  path: UniswapV3Path<From, To>;
};

/** The API decides which ERC-20 pairs it serves. */
export function uniswapV3(c: UniswapV3ProviderConfig) {
  const provider = {
    /** `undefined` for ETH or the same token twice. */
    async quote<From extends Address, To extends Address>(
      r: UniswapV3Request<From, To>,
    ): Promise<UniswapV3Quote<From, To> | undefined> {
      assertSlippage(r.maxSlippageBps);
      if (isAddressEqual(r.from, r.to) || isAddressEqual(r.from, ETH) || isAddressEqual(r.to, ETH)) {
        return undefined;
      }
      const { route, expectedOut } = await fetchUniswapV3Route(
        { tokenIn: r.from, tokenOut: r.to, amount: r.amount, swapper: c.steps.address },
        c.api,
      );
      return {
        path: pathOf(route, r),
        amount: r.amount,
        expectedOut,
        minOut: lessSlippage(expectedOut, r.maxSlippageBps),
        quotedAt: nowSeconds(),
      };
    },

    step<From extends Address, To extends Address>(
      q: UniswapV3Quote<From, To>,
      o: SwapStepOptions = {},
    ): Step<From, To> {
      return c.steps.exactIn({ path: q.path, minOut: o.minOut ?? q.minOut });
    },
  } satisfies SwapProvider<UniswapV3Request, UniswapV3Quote>;
  return provider;
}

type UniswapApiHop = {
  type: string;
  tokenIn: { address: Address };
  tokenOut: { address: Address };
  /** The pool's fee tier, as `uint24` in the path. */
  fee: string;
};

/** A free key comes from the Uniswap Developer Platform. */
const UNISWAP_API_URL = 'https://trade-api.gateway.uniswap.org/v1';

/** Exact input on V3 pools only, so the adapter can run the route. */
async function fetchUniswapV3Route(
  q: { tokenIn: Address; tokenOut: Address; amount: bigint; swapper: Address },
  options: UniswapApiOptions,
): Promise<{ route: UniswapApiHop[][]; expectedOut: bigint }> {
  const response = await apiFetch('Uniswap quote', `${options.baseUrl ?? UNISWAP_API_URL}/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': options.apiKey },
    body: JSON.stringify({
      type: 'EXACT_INPUT',
      amount: String(q.amount),
      tokenInChainId: ETHEREUM_CHAIN_ID,
      tokenOutChainId: ETHEREUM_CHAIN_ID,
      tokenIn: q.tokenIn,
      tokenOut: q.tokenOut,
      swapper: q.swapper,
      protocols: ['V3'],
      routingPreference: 'BEST_PRICE',
    }),
  });
  if (!response.ok) {
    const { detail }: { detail?: string } = await response.json().catch(() => ({}));
    throw new QuoteError(
      statusReason(response.status),
      `Uniswap quote returned ${response.status}${detail ? `: ${detail}` : ''}`,
    );
  }
  const body: {
    routing: string;
    quote: { output: { amount: string }; route: UniswapApiHop[][] };
  } = await response.json();
  if (body.routing !== 'CLASSIC') {
    throw new QuoteError('config', `Uniswap quoted a ${body.routing} swap, not a swap on pools`);
  }
  return { route: body.quote.route, expectedOut: BigInt(body.quote.output.amount) };
}

/** One path of V3 pools, as the adapter runs it. */
function pathOf<From extends Address, To extends Address>(
  route: UniswapApiHop[][],
  request: { from: From; to: To },
): UniswapV3Path<From, To> {
  const [hops, ...more] = route;
  if (!hops || more.length > 0) {
    throw new QuoteError(
      'config',
      `Uniswap routes ${request.from} to ${request.to} over ${route.length} paths, and the adapter runs one`,
    );
  }
  if (hops.some(hop => hop.type !== 'v3-pool')) {
    throw new QuoteError('config', `Uniswap routes ${request.from} to ${request.to} over pools that are not all V3`);
  }
  const first = hops[0]!;
  const last = hops[hops.length - 1]!;
  if (!isAddressEqual(first.tokenIn.address, request.from) || !isAddressEqual(last.tokenOut.address, request.to)) {
    throw new QuoteError(
      'config',
      `Uniswap routed ${first.tokenIn.address} to ${last.tokenOut.address}, not the request`,
    );
  }
  const middle = hops.slice(0, -1).map(hop => ({ fee: Number(hop.fee), tokenOut: getAddress(hop.tokenOut.address) }));
  return { tokenIn: request.from, hops: [...middle, { fee: Number(last.fee), tokenOut: request.to }] };
}
