import type { Address } from 'viem';

import { apiFetch, statusReason } from '../api.js';
import { ETHEREUM_CHAIN_ID, QuoteError } from '../types.js';

/** Across' app API. */
export const ACROSS_API_URL = 'https://app.across.to/api';

export type AcrossApiOptions = {
  /** Default `ACROSS_API_URL`. */
  baseUrl?: string;
};

/** `undefined` when Across has the route disabled. Throws with the Across reason otherwise. */
export async function fetchAcrossSuggestedFees(
  q: { inputToken: Address; outputToken: Address; destinationChainId: number; amount: bigint },
  options: AcrossApiOptions = {},
): Promise<AcrossSuggestedFees | undefined> {
  const params = new URLSearchParams({
    inputToken: q.inputToken,
    outputToken: q.outputToken,
    originChainId: String(ETHEREUM_CHAIN_ID),
    destinationChainId: String(q.destinationChainId),
    amount: String(q.amount),
    allowUnmatchedDecimals: 'true',
  });
  const response = await acrossFetch(`/suggested-fees?${params}`, options);
  const body:
    | undefined
    | {
        totalRelayFee: { total: string };
        relayerGasFee: { total: string };
        limits: { minDeposit: string; maxDeposit: string };
        inputToken: { decimals: number };
        outputToken: { decimals: number };
        estimatedFillTimeSec: number;
      } = await checkedJson('suggested-fees', response, [ROUTE_NOT_ENABLED]);
  if (!body) {
    return undefined;
  }
  return {
    totalRelayFee: BigInt(body.totalRelayFee.total),
    relayerGasFee: BigInt(body.relayerGasFee.total),
    inputDecimals: body.inputToken.decimals,
    outputDecimals: body.outputToken.decimals,
    minDeposit: BigInt(body.limits.minDeposit),
    maxDeposit: BigInt(body.limits.maxDeposit),
    estimatedFillTimeSec: body.estimatedFillTimeSec,
  };
}

/** Across does not serve the pair, so the quote is `undefined`. */
const ROUTE_NOT_ENABLED = 'ROUTE_NOT_ENABLED';

export function acrossFetch(path: string, options: AcrossApiOptions): Promise<Response> {
  return apiFetch('Across', `${options.baseUrl ?? ACROSS_API_URL}${path}`);
}

/** The body of a 2xx, or `undefined` on an `unsupported` Across code. Throws with the Across reason, `amount` for a deposit outside the limits. */
export async function checkedJson<T>(
  name: string,
  response: Response,
  unsupported: readonly string[] = [],
): Promise<T | undefined> {
  if (!response.ok) {
    const { code, message }: { code?: string; message?: string } = await response.json().catch(() => ({}));
    if (code !== undefined && unsupported.includes(code)) {
      return undefined;
    }
    const reason = code === 'AMOUNT_TOO_LOW' || code === 'AMOUNT_TOO_HIGH' ? 'amount' : statusReason(response.status);
    throw new QuoteError(reason, `Across ${name} returned ${response.status}${message ? `: ${message}` : ''}`);
  }
  return await response.json();
}

/** Amounts are in input token units. */
type AcrossSuggestedFees = {
  /** Includes the gas fee. */
  totalRelayFee: bigint;
  relayerGasFee: bigint;
  inputDecimals: number;
  outputDecimals: number;
  minDeposit: bigint;
  maxDeposit: bigint;
  estimatedFillTimeSec: number;
};
