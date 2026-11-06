import { USDC, USDT } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import { RECIPIENT, REFUND_TO, STEPS, mockFetch, stepData } from '../test_helpers.js';
import { across } from './across.js';

const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BNB_USDT: Address = '0x55d398326f99059fF775485246999027B3197955';
const BASE = { chainId: 8_453, token: BASE_USDC };
const AMOUNT = 1_000_000_000n;
// The percentage fee, and twice the gas fee.
const FEE = 100_000n + 2n * 4_006n;

// `GET /suggested-fees` for 1000 USDC to Base, 28 October 2026, without the fields the provider does not read.
const SUGGESTED_FEES = {
  estimatedFillTimeSec: 2,
  totalRelayFee: { pct: '104006000000000', total: '104006' },
  relayerGasFee: { pct: '4006000000000', total: '4006' },
  limits: { minDeposit: '500285', maxDeposit: '1111367815111' },
  inputToken: { address: USDC, symbol: 'USDC', decimals: 6, chainId: 1 },
  outputToken: { address: BASE_USDC, symbol: 'USDC', decimals: 6, chainId: 8453 },
};

const api = mockFetch();

const bridge = across({ steps: STEPS.across, api: { baseUrl: 'https://across.test' } });
const request = { token: USDC, destination: BASE, amount: AMOUNT, maxSlippageBps: 30 };

describe('across', () => {
  it('quotes the deposit less the fee and a gas margin, with minOut at expectedOut', async () => {
    api.respondWith(200, SUGGESTED_FEES);

    const quote = await bridge.quote(request);

    expect(api.spy.mock.calls[0][0]).toBe(
      `https://across.test/suggested-fees?inputToken=${USDC}&outputToken=${BASE_USDC}&originChainId=1` +
        `&destinationChainId=8453&amount=${AMOUNT}&allowUnmatchedDecimals=true`,
    );
    expect(quote).toEqual({
      token: USDC,
      destination: BASE,
      outputDecimals: 6,
      fee: FEE,
      fillTime: 2,
      amount: AMOUNT,
      expectedOut: AMOUNT - FEE,
      minOut: AMOUNT - FEE,
      quotedAt: expect.any(Number),
    });
  });

  it('deposits for the recipient, with the fee of the quote and refundTo as the depositor', async () => {
    api.respondWith(200, SUGGESTED_FEES);
    const quote = (await bridge.quote(request))!;

    expect(stepData(bridge.step(quote, { recipient: RECIPIENT, refundTo: REFUND_TO }))).toEqual(
      stepData(
        STEPS.across.deposit({
          inputToken: USDC,
          destinationChainId: 8_453n,
          outputToken: BASE_USDC,
          outputDecimals: 6,
          recipient: RECIPIENT,
          fee: FEE,
          refundTo: REFUND_TO,
          fillDeadlineOffset: 6 * 3600,
        }),
      ),
    );
  });

  it('scales the output to the destination decimals', async () => {
    api.respondWith(200, {
      ...SUGGESTED_FEES,
      inputToken: { ...SUGGESTED_FEES.inputToken, address: USDT },
      outputToken: { address: BNB_USDT, symbol: 'USDT', decimals: 18, chainId: 56 },
    });

    const quote = (await bridge.quote({ ...request, token: USDT, destination: { chainId: 56, token: BNB_USDT } }))!;

    expect(quote.expectedOut).toBe((AMOUNT - FEE) * 10n ** 12n);
  });

  it('rejects a deposit outside the limits', async () => {
    api.respondWith(200, SUGGESTED_FEES);
    await expect(bridge.quote({ ...request, amount: 1_000n })).rejects.toThrow(
      'Across takes from 500285 to 1111367815111',
    );
  });

  it('is undefined for a disabled route, and rejects an amount outside the limits as amount, a 5xx or a 429 as api, and another 4xx as config', async () => {
    api.respondWith(400, { code: 'ROUTE_NOT_ENABLED', message: 'Route is not enabled.' });
    await expect(bridge.quote(request)).resolves.toBeUndefined();
    api.respondWith(400, { code: 'AMOUNT_TOO_LOW', message: 'Sent amount is too low.' });
    await expect(bridge.quote(request)).rejects.toMatchObject({ reason: 'amount' });
    api.respondWith(502, {});
    await expect(bridge.quote(request)).rejects.toMatchObject({ reason: 'api' });
    api.respondWith(429, {});
    await expect(bridge.quote(request)).rejects.toMatchObject({ reason: 'api' });
    api.respondWith(400, { code: 'INVALID_PARAM', message: 'Invalid token.' });
    await expect(bridge.quote(request)).rejects.toMatchObject({
      reason: 'config',
      message: 'Across suggested-fees returned 400: Invalid token.',
    });
  });

  it('rejects an unreachable API as api', async () => {
    api.spy.mockRejectedValue(new TypeError('fetch failed'));
    await expect(bridge.quote(request)).rejects.toMatchObject({
      reason: 'api',
      message: 'Across failed: fetch failed',
    });
  });
});
