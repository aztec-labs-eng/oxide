import { ETH, UNBOUNDED } from '@oxide/l1-contracts/multi_step/index.js';
import { DAI, USDC, WETH } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';

import { ADAPTERS, STEPS, mockFetch, stepData } from '../test_helpers.js';
import { uniswapV3 } from './uniswap_v3.js';

const DAI_AMOUNT = 2_500n * 10n ** 18n;
const ONE_ETH = 10n ** 18n;
const DAI_USDC_WETH = {
  tokenIn: DAI,
  hops: [
    { fee: 100, tokenOut: USDC },
    { fee: 500, tokenOut: WETH },
  ],
} as const;

const api = mockFetch();

const uniswap = uniswapV3({
  api: { apiKey: 'key', baseUrl: 'https://uniswap.test' },
  steps: STEPS.uniswapV3,
});
const request = { from: DAI, to: WETH, amount: DAI_AMOUNT, maxSlippageBps: 30 };
const HOP = { tokenIn: DAI, tokenOut: WETH, fee: '500' };

const DAI_USDC_WETH_QUOTE = classicQuote(
  [
    [
      { tokenIn: DAI, tokenOut: USDC, fee: '100' },
      { tokenIn: USDC, tokenOut: WETH, fee: '500' },
    ],
  ],
  ONE_ETH,
);

describe('uniswapV3', () => {
  it('asks the API for a V3 route, and quotes its output less the slippage', async () => {
    api.respondWith(200, DAI_USDC_WETH_QUOTE);

    const quote = await uniswap.quote(request);

    const [url, init] = api.spy.mock.calls[0];
    expect(url).toBe('https://uniswap.test/quote');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json', 'x-api-key': 'key' });
    expect(JSON.parse(init?.body as string)).toEqual({
      type: 'EXACT_INPUT',
      amount: String(DAI_AMOUNT),
      tokenInChainId: 1,
      tokenOutChainId: 1,
      tokenIn: DAI,
      tokenOut: WETH,
      swapper: ADAPTERS.uniswapV3.address,
      protocols: ['V3'],
      routingPreference: 'BEST_PRICE',
    });
    expect(quote).toEqual({
      path: DAI_USDC_WETH,
      amount: DAI_AMOUNT,
      expectedOut: ONE_ETH,
      minOut: 997_000n * 10n ** 12n,
      quotedAt: expect.any(Number),
    });
  });

  it('swaps along the path with the bound, or with the override', async () => {
    api.respondWith(200, DAI_USDC_WETH_QUOTE);
    const quote = (await uniswap.quote(request))!;

    expect(stepData(uniswap.step(quote))).toEqual(
      stepData(STEPS.uniswapV3.exactIn({ path: DAI_USDC_WETH, minOut: quote.minOut })),
    );
    expect(stepData(uniswap.step(quote, { minOut: UNBOUNDED }))).toEqual(
      stepData(STEPS.uniswapV3.exactIn({ path: DAI_USDC_WETH, minOut: UNBOUNDED })),
    );
  });

  it('rejects a route split over several paths, since the adapter runs one', async () => {
    api.respondWith(200, classicQuote([[HOP], [HOP]], ONE_ETH));
    await expect(uniswap.quote(request)).rejects.toThrow('over 2 paths, and the adapter runs one');
  });

  it('rejects a route with a pool that is not V3', async () => {
    api.respondWith(200, classicQuote([[{ ...HOP, type: 'v2-pool' }]], ONE_ETH));
    await expect(uniswap.quote(request)).rejects.toThrow('not all V3');
  });

  it('rejects a quote that is not a classic swap', async () => {
    api.respondWith(200, { ...classicQuote([[HOP]], ONE_ETH), routing: 'DUTCH_V2' });
    await expect(uniswap.quote(request)).rejects.toThrow('Uniswap quoted a DUTCH_V2 swap');
  });

  it('rejects with the API reason when it has no quote', async () => {
    api.respondWith(404, { errorCode: 'ResourceNotFound', detail: 'No quotes available' });
    await expect(uniswap.quote(request)).rejects.toMatchObject({
      reason: 'config',
      message: 'Uniswap quote returned 404: No quotes available',
    });
  });

  it('does not quote ETH, since the adapter swaps ERC-20 tokens only', async () => {
    await expect(uniswap.quote({ ...request, to: ETH })).resolves.toBeUndefined();
    expect(api.spy).not.toHaveBeenCalled();
  });
});

/** A `POST /quote` response with a CLASSIC route of V3 pools, as the API's schema describes it. */
function classicQuote(route: { tokenIn: string; tokenOut: string; fee: string; type?: string }[][], amountOut: bigint) {
  return {
    requestId: 'r',
    routing: 'CLASSIC',
    quote: {
      output: { amount: String(amountOut), token: WETH },
      route: route.map(hops =>
        hops.map(hop => ({
          type: hop.type ?? 'v3-pool',
          tokenIn: { address: hop.tokenIn.toLowerCase() },
          tokenOut: { address: hop.tokenOut.toLowerCase() },
          fee: hop.fee,
          amountIn: '1',
          amountOut: '1',
        })),
      ),
    },
  };
}
