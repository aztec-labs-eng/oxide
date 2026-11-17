import type { Address } from 'viem';

import { ETHEREUM_CHAIN_ID } from '../types.js';
import { fetchWithTimeout } from '../utils.js';

export const ACROSS_API_URL = 'https://app.across.to/api';

export type AcrossApiOptions = {
  baseUrl?: string;
};

export async function fetchAcrossSuggestedFees(
  request: { inputToken: Address; outputToken: Address; destinationChainId: number; amount: bigint },
  options: AcrossApiOptions = {},
): Promise<AcrossSuggestedFees | undefined> {
  const params = new URLSearchParams({
    inputToken: request.inputToken,
    outputToken: request.outputToken,
    originChainId: String(ETHEREUM_CHAIN_ID),
    destinationChainId: String(request.destinationChainId),
    amount: String(request.amount),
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

const ROUTE_NOT_ENABLED = 'ROUTE_NOT_ENABLED';

export function acrossFetch(path: string, options: AcrossApiOptions): Promise<Response> {
  return fetchWithTimeout(`${options.baseUrl ?? ACROSS_API_URL}${path}`);
}

/** `undefined` on an `unsupported` Across code. */
async function checkedJson<Body>(
  name: string,
  response: Response,
  unsupported: readonly string[] = [],
): Promise<Body | undefined> {
  if (!response.ok) {
    const { code, message }: { code?: string; message?: string } = await response.json().catch(() => ({}));
    if (code !== undefined && unsupported.includes(code)) {
      return undefined;
    }
    throw new Error(`Across ${name} returned ${response.status}${message ? `: ${message}` : ''}`);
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
