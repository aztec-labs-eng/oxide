import { type Address, type Hex, decodeFunctionData, parseAbi } from 'viem';

import type { BridgeDestination } from '../types.js';
import { fetchWithTimeout } from '../utils.js';

export type LifiApiOptions = {
  baseUrl?: string;
};

/** `undefined` when no solver quotes. */
export async function fetchLifiQuote(
  request: LifiQuoteRequest,
  options: LifiApiOptions = {},
): Promise<LifiQuote | undefined> {
  const response = await lifiFetch(
    '/api/v1/integrator/quote/request',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user: { chain: caip2('evm', request.input.chainId), address: request.user },
        intent: {
          intentType: 'oif-swap',
          inputs: [
            {
              chain: caip2('evm', request.input.chainId),
              user: request.user,
              asset: request.input.token,
              amount: String(request.input.amount),
            },
          ],
          outputs: [
            {
              chain: caip2(request.output.kind, request.output.chainId),
              receiver: request.output.receiver,
              asset: request.output.token,
              amount: null,
            },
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
    throw new Error(`LI.FI quoted an order of type ${quote.order.type}, not ${LIFI_ORDER_TYPE}`);
  }
  return {
    quoteId: quote.quoteId,
    validUntil: quote.validUntil,
    inputSettler: quote.order.openIntentTx.to,
    order: decodeOpen(quote.order.openIntentTx.data),
  };
}

export const INPUT_SETTLER_ABI = parseAbi([
  'function open((address user, uint256 nonce, uint256 originChainId, uint32 expires, uint32 fillDeadline, address inputOracle, uint256[2][] inputs, (bytes32 oracle, bytes32 settler, uint256 chainId, bytes32 token, uint256 amount, bytes32 recipient, bytes callbackData, bytes context)[] outputs) order)',
]);

/** `StandardOrder`. */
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
  inputSettler: Address;
  order: LifiStandardOrder;
};

type LifiQuoteRequest = {
  /** Gets the input back on failure. */
  user: Address;
  input: { chainId: number; token: Address; amount: bigint };
  /** In the address format of the chain. */
  output: { kind: BridgeDestination['kind']; chainId: number; token: string; receiver: string };
};

const LIFI_ORDER_TYPE = 'oif-user-open-v0';

function decodeOpen(data: Hex): LifiStandardOrder {
  try {
    return decodeFunctionData({ abi: INPUT_SETTLER_ABI, data }).args[0];
  } catch (error) {
    throw new Error(`LI.FI's openIntentTx does not call open: ${(error as Error).message}`);
  }
}

function caip2(kind: BridgeDestination['kind'], chainId: number): string {
  return `${kind === 'evm' ? 'eip155' : 'solana'}:${chainId}`;
}

const LIFI_ORDER_API_URL = 'https://order.li.fi';

function lifiFetch(path: string, init: RequestInit, options: LifiApiOptions): Promise<Response> {
  return fetchWithTimeout(`${options.baseUrl ?? LIFI_ORDER_API_URL}${path}`, init);
}

async function checkedJson<Body>(name: string, response: Response): Promise<Body> {
  if (!response.ok) {
    const { message }: { message?: string } = await response.json().catch(() => ({}));
    throw new Error(`LI.FI ${name} returned ${response.status}${message ? `: ${message}` : ''}`);
  }
  return await response.json();
}
