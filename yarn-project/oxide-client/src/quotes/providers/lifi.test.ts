import { ETH, lifiSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, decodeFunctionData, encodeFunctionData, pad, zeroAddress } from 'viem';

import {
  ADAPTERS,
  RECIPIENT,
  REFUND_TO,
  SOLANA_RECIPIENT,
  SOLANA_RECIPIENT_BYTES,
  SOLANA_USDC,
  SOLANA_USDC_BYTES,
  mockFetch,
  stepData,
} from '../test_helpers.js';
import { lifi } from './lifi.js';
import { INPUT_SETTLER_ABI, fetchLifiQuote } from './lifi_api.js';

// As the recorded quote names them.
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const USDT: Address = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BASE = { kind: 'evm', chainId: 8_453, token: BASE_USDC } as const;
const SOLANA = { kind: 'solana', token: SOLANA_USDC } as const;
const AMOUNT = 1_000_000_000n;
const INPUT_SETTLER: Address = '0x00fC00edbe7C003b006f870068c548940000223e';
const INPUT_ORACLE: Address = '0x008C3800F3Ad9b3B662d002E90Cc00000000eE17';
const OUTPUT_SETTLER = '0x00000000000000000000000075220b7600c300005038432a0000f308e0000068';
// A same-chain order proves its fill on the output settler.
const SAME_CHAIN_ORACLE: Address = '0x75220b7600c300005038432a0000f308e0000068';
const QUOTED_AT = 1_793_207_711;
const FILL_DEADLINE = 1_793_208_518;
const EXPIRES = 1_793_380_718;
const NONCE = 2_167_855_352_243_918_562_096_694_210_198_836_354n;
const CONTEXT = '0xe0000000000000000000000000fc03bb2f5b429a7d1d0ae57e316ba2d34f118a886ae22ec8';
const EXPECTED_OUT = 999_901_311n;
const MIN_OUT = 996_901_607n;

// `POST /api/v1/integrator/quote/request` for 1000 USDC to Base USDC.
const QUOTE = {
  order: {
    type: 'oif-user-open-v0',
    openIntentTx: {
      chain: 'eip155:1',
      to: INPUT_SETTLER,
      data: '0x7515fd56000000000000000000000000000000000000000000000000000000000000002000000000000000000000000011111111111111111111111111111111111111110000000000000000000000000000000001a183855e737bf03b1ad521910514820000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000006ae4d16e000000000000000000000000000000000000000000000000000000006ae230c6000000000000000000000000008c3800f3ad9b3b662d002e90cc00000000ee17000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000001600000000000000000000000000000000000000000000000000000000000000001000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48000000000000000000000000000000000000000000000000000000003b9aca0000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000008c3800f3ad9b3b662d002e90cc00000000ee1700000000000000000000000075220b7600c300005038432a0000f308e00000680000000000000000000000000000000000000000000000000000000000002105000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000003b99487f00000000000000000000000011111111111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000025e0000000000000000000000000fc03bb2f5b429a7d1d0ae57e316ba2d34f118a886ae22ec8000000000000000000000000000000000000000000000000000000',
      gasRequired: '250000',
    },
    checks: { allowances: [] },
  },
  validUntil: 1_793_207_956,
  quoteId: 'quote_AaGDhV5ze_A7GtUhkQUUgg',
  provider: 'LI.FI Intent',
  preview: {
    inputs: [{ chain: 'eip155:1', user: REFUND_TO, asset: USDC.toLowerCase(), amount: '1000000000' }],
    outputs: [{ chain: 'eip155:8453', receiver: RECIPIENT, asset: BASE_USDC.toLowerCase(), amount: '999901311' }],
  },
  failureHandling: 'refund-automatic',
  partialFill: false,
  metadata: {
    oracle: { input: INPUT_ORACLE, output: INPUT_ORACLE },
    exclusiveFor: '0xfc03bb2f5b429a7d1d0ae57e316ba2d34f118a88',
  },
};

const api = mockFetch();

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(QUOTED_AT * 1000);
});

const steps = lifiSteps(ADAPTERS.lifi, { chainId: 1n });
const config = {
  steps,
  inputSettler: INPUT_SETTLER,
  inputOracles: { sameChain: SAME_CHAIN_ORACLE, crossChain: INPUT_ORACLE },
  api: { baseUrl: 'https://lifi.test' },
};
const intents = lifi(config);
// The order of `QUOTE`, as the adapter opens it.
const ORDER = {
  token: USDC,
  destinationChainId: 8_453n,
  inputSettler: INPUT_SETTLER,
  inputOracle: INPUT_ORACLE,
  outputOracle: pad(INPUT_ORACLE, { size: 32 }).toLowerCase() as Hex,
  outputSettler: OUTPUT_SETTLER as Hex,
  outputToken: BASE_USDC,
  recipient: pad(RECIPIENT, { size: 32 }),
  nonce: NONCE,
  fillWindow: FILL_DEADLINE - QUOTED_AT,
  expiryWindow: EXPIRES - QUOTED_AT,
  context: CONTEXT as Hex,
};
const request = { token: USDC, destination: BASE, amount: AMOUNT, recipient: RECIPIENT };

describe('fetchLifiQuote', () => {
  it('decodes the order out of the transaction that the quote opens', async () => {
    api.respondWith(200, { quotes: [QUOTE] });

    const quote = await fetchLifiQuote(
      { user: REFUND_TO, input: { chainId: 1, token: USDC, amount: AMOUNT }, output: { ...BASE, receiver: RECIPIENT } },
      { baseUrl: 'https://lifi.test' },
    );

    const [url, init] = api.spy.mock.calls[0];
    expect(url).toBe('https://lifi.test/api/v1/integrator/quote/request');
    expect(JSON.parse(init?.body as string)).toEqual({
      user: { chain: 'eip155:1', address: REFUND_TO },
      intent: {
        intentType: 'oif-swap',
        inputs: [{ chain: 'eip155:1', user: REFUND_TO, asset: USDC, amount: '1000000000' }],
        outputs: [{ chain: 'eip155:8453', receiver: RECIPIENT, asset: BASE_USDC, amount: null }],
        swapType: 'exact-input',
      },
      supportedTypes: ['oif-user-open-v0'],
    });
    expect(quote).toMatchObject({
      quoteId: 'quote_AaGDhV5ze_A7GtUhkQUUgg',
      validUntil: 1_793_207_956,
      inputSettler: INPUT_SETTLER,
      order: {
        user: '0x1111111111111111111111111111111111111111',
        originChainId: 1n,
        expires: EXPIRES,
        fillDeadline: FILL_DEADLINE,
        inputOracle: INPUT_ORACLE,
        inputs: [[BigInt(USDC), AMOUNT]],
        outputs: [
          {
            oracle: pad(INPUT_ORACLE, { size: 32 }).toLowerCase(),
            settler: OUTPUT_SETTLER,
            chainId: 8_453n,
            token: pad(BASE_USDC, { size: 32 }).toLowerCase(),
            amount: EXPECTED_OUT,
            recipient: pad('0x1111111111111111111111111111111111111111', { size: 32 }),
            callbackData: '0x',
          },
        ],
      },
    });
  });

  it('is undefined when no solver quotes', async () => {
    api.respondWith(200, { quotes: [] });

    await expect(
      fetchLifiQuote({
        user: REFUND_TO,
        input: { chainId: 1, token: USDC, amount: AMOUNT },
        output: { ...BASE, receiver: RECIPIENT },
      }),
    ).resolves.toBeUndefined();
  });
});

describe('lifi', () => {
  it('quotes for the adapter as the user and for the recipient, with the windows from now', async () => {
    api.respondWith(200, { quotes: [QUOTE] });

    const quote = await intents.quote(request);

    expect(JSON.parse(api.spy.mock.calls[0][1]?.body as string)).toMatchObject({
      user: { chain: 'eip155:1', address: ADAPTERS.lifi.address },
      intent: {
        inputs: [{ chain: 'eip155:1', user: ADAPTERS.lifi.address, asset: USDC, amount: String(AMOUNT) }],
        outputs: [{ chain: 'eip155:8453', receiver: RECIPIENT, asset: BASE_USDC, amount: null }],
      },
    });
    expect(quote).toEqual({
      order: ORDER,
      expectedOut: EXPECTED_OUT,
      validUntil: 1_793_207_956,
    });
  });

  it('opens the quoted order for refundTo, bounded at the minOut of the caller', async () => {
    api.respondWith(200, { quotes: [QUOTE] });
    const quote = await intents.quote(request);

    expect(stepData(intents.step(quote, { refundTo: REFUND_TO, minOut: MIN_OUT }))).toEqual(
      stepData(steps.open({ ...ORDER, refundTo: REFUND_TO, minOut: MIN_OUT })),
    );
  });

  it('swaps on Ethereum through a same-chain order', async () => {
    api.respondWith(200, { quotes: [sameChainQuote(USDT, 999_000_000n)] });

    const quote = await intents.quote({ ...request, destination: { kind: 'evm', chainId: 1, token: USDT } });

    expect(JSON.parse(api.spy.mock.calls[0][1]?.body as string).intent.outputs).toEqual([
      { chain: 'eip155:1', receiver: RECIPIENT, asset: USDT, amount: null },
    ]);
    expect(quote).toMatchObject({
      order: { destinationChainId: 1n, inputOracle: SAME_CHAIN_ORACLE },
      expectedOut: 999_000_000n,
    });
  });

  it('asks for the native token as zero, which LI.FI quotes, and keeps ETH in the order', async () => {
    api.respondWith(200, { quotes: [sameChainQuote(zeroAddress, 1n)] });

    const quote = await intents.quote({ ...request, destination: { kind: 'evm', chainId: 1, token: ETH } });

    expect(JSON.parse(api.spy.mock.calls[0][1]?.body as string).intent.outputs[0].asset).toBe(zeroAddress);
    expect(quote.order.outputToken).toBe(ETH);
  });

  it('rejects a quote for another settler than the configured one', async () => {
    api.respondWith(200, { quotes: [QUOTE] });
    await expect(lifi({ ...config, inputSettler: REFUND_TO }).quote(request)).rejects.toThrow(
      `LI.FI quoted for the settler ${INPUT_SETTLER}, but the orders open on ${REFUND_TO}`,
    );
  });

  it('rejects a quote for another oracle than the configured one for its destination', async () => {
    api.respondWith(200, { quotes: [QUOTE] });
    const inputOracles = { sameChain: INPUT_ORACLE, crossChain: REFUND_TO };
    await expect(lifi({ ...config, inputOracles }).quote(request)).rejects.toThrow(
      `LI.FI quoted for the oracle ${INPUT_ORACLE}, but this order proves on ${REFUND_TO}`,
    );
  });

  it('rejects when no solver quotes', async () => {
    api.respondWith(200, { quotes: [] });
    await expect(intents.quote(request)).rejects.toThrow('No LI.FI solver quotes');
  });

  it('rejects a quote that has already passed its fill deadline', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(FILL_DEADLINE * 1000);
    api.respondWith(200, { quotes: [QUOTE] });
    await expect(intents.quote(request)).rejects.toThrow(
      `The fill deadline ${FILL_DEADLINE} of the LI.FI quote has passed`,
    );
  });

  it('quotes to Solana in base58, and orders the output to the bytes of the recipient', async () => {
    api.respondWith(200, { quotes: [solanaQuote()] });

    const quote = await intents.quote({ ...request, destination: SOLANA, recipient: SOLANA_RECIPIENT });

    expect(JSON.parse(api.spy.mock.calls[0][1]?.body as string).intent.outputs).toEqual([
      { chain: 'solana:1151111081099710', receiver: SOLANA_RECIPIENT, asset: SOLANA_USDC, amount: null },
    ]);
    expect(quote.order).toMatchObject({
      destinationChainId: 1_151_111_081_099_710n,
      outputToken: SOLANA_USDC_BYTES,
      recipient: SOLANA_RECIPIENT_BYTES,
    });
  });
});

/** `QUOTE` with its output on Ethereum. */
function sameChainQuote(token: Address, amount: bigint) {
  return quoteWithOutput({ chainId: 1n, token: pad(token, { size: 32 }), amount }, SAME_CHAIN_ORACLE);
}

/** `QUOTE` with its output in USDC on Solana. */
function solanaQuote() {
  const output = { chainId: 1_151_111_081_099_710n, token: SOLANA_USDC_BYTES, amount: EXPECTED_OUT } as const;
  return quoteWithOutput(output, INPUT_ORACLE);
}

function quoteWithOutput(output: { chainId: bigint; token: Hex; amount: bigint }, inputOracle: Address) {
  const data = QUOTE.order.openIntentTx.data as Hex;
  const [order] = decodeFunctionData({ abi: INPUT_SETTLER_ABI, data }).args;
  const outputs = order.outputs.map(quoted => ({ ...quoted, ...output }));
  const quoteData = encodeFunctionData({
    abi: INPUT_SETTLER_ABI,
    functionName: 'open',
    args: [{ ...order, inputOracle, outputs }],
  });
  return { ...QUOTE, order: { ...QUOTE.order, openIntentTx: { ...QUOTE.order.openIntentTx, data: quoteData } } };
}
