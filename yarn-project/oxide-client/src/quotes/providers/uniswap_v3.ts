import { ETH, type Step, type UniswapV3Path, type uniswapV3Steps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, getAddress, isAddressEqual } from 'viem';

import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';
import { stepMinOut } from '../utils.js';
import { type UniswapApiHop, type UniswapApiOptions, fetchUniswapV3Route } from './uniswap_v3_api.js';

export type UniswapV3ProviderConfig = {
  api: UniswapApiOptions;
  steps: ReturnType<typeof uniswapV3Steps>;
};

export type UniswapV3Request<From extends Address = Address, To extends Address = Address> = {
  from: From;
  to: To;
  amount: bigint;
};

export type UniswapV3Quote<From extends Address = Address, To extends Address = Address> = Quote & {
  path: UniswapV3Path<From, To>;
};

export function uniswapV3(config: UniswapV3ProviderConfig) {
  return {
    async quote<From extends Address, To extends Address>(
      request: UniswapV3Request<From, To>,
    ): Promise<UniswapV3Quote<From, To> | undefined> {
      if (
        isAddressEqual(request.from, request.to) ||
        isAddressEqual(request.from, ETH) ||
        isAddressEqual(request.to, ETH)
      ) {
        return undefined;
      }
      const { route, expectedOut } = await fetchUniswapV3Route(
        { tokenIn: request.from, tokenOut: request.to, amount: request.amount, swapper: config.steps.address },
        config.api,
      );
      return {
        path: pathOf(route, request),
        expectedOut,
      };
    },

    step<From extends Address, To extends Address>(
      quote: UniswapV3Quote<From, To>,
      options: SwapStepOptions,
    ): Step<From, To> {
      return config.steps.exactIn({ path: quote.path, minOut: stepMinOut(quote, options) });
    },
  } satisfies SwapProvider<UniswapV3Request, UniswapV3Quote>;
}

function pathOf<From extends Address, To extends Address>(
  route: UniswapApiHop[][],
  request: { from: From; to: To },
): UniswapV3Path<From, To> {
  const [hops, ...more] = route;
  if (!hops || more.length > 0) {
    throw new Error(
      `Uniswap routes ${request.from} to ${request.to} over ${route.length} paths, and the adapter runs one`,
    );
  }
  if (hops.some(hop => hop.type !== 'v3-pool')) {
    throw new Error(`Uniswap routes ${request.from} to ${request.to} over pools that are not all V3`);
  }
  const first = hops[0]!;
  const last = hops[hops.length - 1]!;
  if (!isAddressEqual(first.tokenIn.address, request.from) || !isAddressEqual(last.tokenOut.address, request.to)) {
    throw new Error(`Uniswap routed ${first.tokenIn.address} to ${last.tokenOut.address}, not the request`);
  }
  const middle = hops.slice(0, -1).map(hop => ({ fee: Number(hop.fee), tokenOut: getAddress(hop.tokenOut.address) }));
  return { tokenIn: request.from, hops: [...middle, { fee: Number(last.fee), tokenOut: request.to }] };
}
