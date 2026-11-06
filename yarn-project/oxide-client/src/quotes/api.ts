import { QuoteError } from './types.js';

/** A request of a quote. A rejection is `api`, so the caller can retry. */
export async function apiCall<T>(name: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw new QuoteError('api', `${name} failed: ${(error as Error).message}`);
  }
}

/** `fetch` with the quote timeout. */
export function apiFetch(name: string, url: string, init: RequestInit = {}): Promise<Response> {
  return apiCall(name, fetch(url, { ...init, signal: AbortSignal.timeout(API_TIMEOUT_MS) }));
}

/** A 5xx, a rate limit or a timeout is the API, so retry. Any other 4xx is the request. */
export function statusReason(status: number) {
  return status >= 500 || status === 429 || status === 408 ? 'api' : 'config';
}

/** Unix seconds, the `quotedAt` of a quote. */
export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

const API_TIMEOUT_MS = 10_000;
