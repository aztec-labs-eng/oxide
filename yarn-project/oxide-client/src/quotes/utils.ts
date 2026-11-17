import type { Quote, SwapStepOptions } from './types.js';

export function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export function stepMinOut(quote: Quote, options: SwapStepOptions) {
  return 'minOut' in options ? options.minOut : subtractSlippage(quote.expectedOut, options.maxSlippageBps);
}

function subtractSlippage(amount: bigint, maxSlippageBps: number): bigint {
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= BPS_DENOMINATOR) {
    throw new Error(`maxSlippageBps (${maxSlippageBps}) must be an integer from 0 to ${BPS_DENOMINATOR - 1}`);
  }
  return (amount * BigInt(BPS_DENOMINATOR - maxSlippageBps)) / BigInt(BPS_DENOMINATOR);
}

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const BPS_DENOMINATOR = 10_000;
