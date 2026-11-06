import { type Address, type Hex, decodeFunctionData, parseAbi } from 'viem';

import { apiFetch, statusReason } from '../api.js';
import { QuoteError } from '../types.js';

export type LifiApiOptions = {
  /** Default `https://order.li.fi`. */
  baseUrl?: string;
};

/** `StandardOrder`, as `openIntentTx` opens it. */
type LifiStandardOrder = {
  user: Address;
  nonce: bigint;
  originChainId: bigint;
  /** Unix seconds. */
  expires: number;
  /** Unix seconds. */
  fillDeadline: number;
  inputOracle: Address;
  /** `[token as uint256, amount]` pairs. */
  inputs: readonly (readonly [bigint, bigint])[];
  outputs: readonly {
    oracle: Hex;
    settler: Hex;
    chainId: bigint;
    token: Hex;
    amount: bigint;
    recipient: Hex;
    callbackData: Hex;
    context: Hex;
  }[];
};

type LifiQuote = {
  quoteId: string;
  /** Unix seconds. */
  validUntil: number;
  /** The `to` of `openIntentTx`. */
  inputSettler: Address;
  order: LifiStandardOrder;
};

type LifiQuoteRequest = {
  /** Gets the input back on failure. */
  user: Address;
  input: { chainId: number; token: Address; amount: bigint };
  output: { chainId: number; token: Address; receiver: Address };
};

/** The best quote, or `undefined` when no solver quotes now. The order is decoded out of the server's transaction, because the adapter opens it. */
export async function fetchLifiQuote(
  q: LifiQuoteRequest,
  options: LifiApiOptions = {},
): Promise<LifiQuote | undefined> {
  const response = await lifiFetch(
    '/api/v1/integrator/quote/request',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user: { chain: caip2(q.input.chainId), address: q.user },
        intent: {
          intentType: 'oif-swap',
          inputs: [
            { chain: caip2(q.input.chainId), user: q.user, asset: q.input.token, amount: String(q.input.amount) },
          ],
          outputs: [
            { chain: caip2(q.output.chainId), receiver: q.output.receiver, asset: q.output.token, amount: null },
          ],
          swapType: 'exact-input',
        },
        supportedTypes: [LIFI_ORDER_TYPE],
      }),
    },
    options,
  );
  const body: {
    quotes: {
      quoteId: string;
      validUntil: number;
      order: { type: string; openIntentTx: { to: Address; data: Hex } };
    }[];
  } = await checkedJson('quote', response);
  const [quote] = body.quotes;
  if (!quote) {
    return undefined;
  }
  if (quote.order.type !== LIFI_ORDER_TYPE) {
    throw new QuoteError('config', `LI.FI quoted an order of type ${quote.order.type}, not ${LIFI_ORDER_TYPE}`);
  }
  return {
    quoteId: quote.quoteId,
    validUntil: quote.validUntil,
    inputSettler: quote.order.openIntentTx.to,
    order: decodeOpen(quote.order.openIntentTx.data),
  };
}

/** The `open` of the input settler, which `openIntentTx` calls. */
export const INPUT_SETTLER_ABI = parseAbi([
  'function open((address user, uint256 nonce, uint256 originChainId, uint32 expires, uint32 fillDeadline, address inputOracle, uint256[2][] inputs, (bytes32 oracle, bytes32 settler, uint256 chainId, bytes32 token, uint256 amount, bytes32 recipient, bytes callbackData, bytes context)[] outputs) order)',
]);

const LIFI_ORDER_TYPE = 'oif-user-open-v0';

function decodeOpen(data: Hex): LifiStandardOrder {
  try {
    return decodeFunctionData({ abi: INPUT_SETTLER_ABI, data }).args[0];
  } catch (error) {
    throw new QuoteError('config', `LI.FI's openIntentTx does not call open: ${(error as Error).message}`);
  }
}

function caip2(chainId: number): string {
  return `eip155:${chainId}`;
}

/** LI.FI's order server. */
const LIFI_ORDER_API_URL = 'https://order.li.fi';

function lifiFetch(path: string, init: RequestInit, options: LifiApiOptions): Promise<Response> {
  return apiFetch('LI.FI quote', `${options.baseUrl ?? LIFI_ORDER_API_URL}${path}`, init);
}

async function checkedJson<T>(name: string, response: Response): Promise<T> {
  if (!response.ok) {
    const { message }: { message?: string } = await response.json().catch(() => ({}));
    throw new QuoteError(
      statusReason(response.status),
      `LI.FI ${name} returned ${response.status}${message ? `: ${message}` : ''}`,
    );
  }
  return await response.json();
}
