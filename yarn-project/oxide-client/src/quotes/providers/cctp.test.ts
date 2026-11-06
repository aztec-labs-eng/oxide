import { CctpFinality } from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';
import { USDC } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import { RECIPIENT, REFUND_TO, STEPS, mockFetch, stepData, testAddress } from '../test_helpers.js';
import { cctp } from './cctp.js';

const BASE_USDC: Address = testAddress('b1');
const BASE = { chainId: 8_453, token: BASE_USDC };
const AMOUNT = 1_000_000_000n;
// `GET /v2/burn/USDC/fees/0/6?forward=true`.
const FEES = [
  { finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 112666, med: 124232, high: 135797 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 112666, med: 124232, high: 135797 } },
];

const api = mockFetch();

const bridge = cctp({
  destinations: [{ chainId: 8_453, domain: 6, usdc: BASE_USDC }],
  steps: STEPS.cctp,
  api: { baseUrl: 'https://cctp.test' },
});
const request = { token: USDC, destination: BASE, amount: AMOUNT, maxSlippageBps: 30 };
// 1 bps of 1000 USDC, plus the forwarding fee.
const MAX_FEE = 100_000n + 135_797n;

describe('cctp', () => {
  it('quotes the burn less the protocol fee and the high forwarding fee, at fast finality', async () => {
    api.respondWith(200, FEES);

    const quote = await bridge.quote(request);

    expect(api.spy.mock.calls[0][0]).toBe('https://cctp.test/v2/burn/USDC/fees/0/6?forward=true');
    expect(quote).toEqual({
      token: USDC,
      destination: BASE,
      destinationDomain: 6,
      finality: CctpFinality.Fast,
      fee: MAX_FEE,
      amount: AMOUNT,
      expectedOut: AMOUNT - MAX_FEE,
      minOut: AMOUNT - MAX_FEE,
      quotedAt: expect.any(Number),
    });
  });

  it('burns and forwards to the recipient, with the max fee and the finality of the quote', async () => {
    api.respondWith(200, FEES);
    const quote = (await bridge.quote(request))!;

    expect(stepData(bridge.step(quote, { recipient: RECIPIENT, refundTo: REFUND_TO }))).toEqual(
      stepData(
        STEPS.cctp.forward({
          destinationDomain: 6,
          recipient: RECIPIENT,
          maxFee: MAX_FEE,
          minFinalityThreshold: CctpFinality.Fast,
        }),
      ),
    );
  });

  it('takes the finality of the request', async () => {
    api.respondWith(200, FEES);

    const quote = await bridge.quote({ ...request, finality: CctpFinality.Standard });

    expect(quote).toMatchObject({ finality: CctpFinality.Standard, fee: 135_797n });
  });

  it('does not quote a destination or a token it does not serve', async () => {
    await expect(bridge.quote({ ...request, token: RECIPIENT })).resolves.toBeUndefined();
    await expect(bridge.quote({ ...request, destination: { chainId: 56, token: BASE_USDC } })).resolves.toBeUndefined();
    await expect(
      bridge.quote({ ...request, destination: { chainId: 8_453, token: RECIPIENT } }),
    ).resolves.toBeUndefined();
    expect(api.spy).not.toHaveBeenCalled();
  });

  it('rejects a burn that the fee takes whole', async () => {
    api.respondWith(200, FEES);

    await expect(bridge.quote({ ...request, amount: 100_000n })).rejects.toThrow('takes the whole burn');
  });
});
