import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import { type JsonRpcFetch, makeFetch } from '@aztec/foundation/json-rpc/client';

const API_KEY_HEADER = 'x-api-key';
const SDK_RETRY_INTERVALS_S = [1, 2, 3];
const RATE_LIMIT_ATTEMPTS = 5;
const RATE_LIMIT_BASE_DELAY_MS = 250;

/** An Aztec node endpoint. `apiKey` is unset for a node that serves anonymous callers. */
export interface AztecNodeEndpoint {
  url: string;
  apiKey?: string;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The node reports a rate limit as an HTTP 429, and the transport gives the status only inside the
 * message it throws. A body that is not JSON never reaches this shape: the transport throws the bare
 * status text before it classifies the status, and its own retry already waits between those
 * attempts. Matching that shape here too would multiply the attempts of the two waits together.
 */
function isRateLimited(err: unknown): boolean {
  return /^Error 429 from server /.test((err as { message?: string })?.message ?? String(err));
}

/**
 * The SDK transport treats every 4xx as final, so a 429 gets no retry and a caller that polls turns
 * one rate limit into a sustained one. This adds the missing wait around the SDK transport, which
 * keeps the SDK's own behaviour for every other failure.
 */
function keyedFetch(apiKey: string): JsonRpcFetch {
  const send = makeFetch(SDK_RETRY_INTERVALS_S, false);
  return async (host, body, extraHeaders = {}, noRetry) => {
    const headers = { ...extraHeaders, [API_KEY_HEADER]: apiKey };
    for (let attempt = 1; ; attempt++) {
      try {
        return await send(host, body, headers, noRetry);
      } catch (err) {
        if (attempt >= RATE_LIMIT_ATTEMPTS || !isRateLimited(err)) {
          throw err;
        }
        await sleep(RATE_LIMIT_BASE_DELAY_MS * 2 ** (attempt - 1));
      }
    }
  };
}

function isSafeForCredentials(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Build the Aztec node client every oxide service and deploy step uses. Without a key the client is
 * the SDK default. With a key every call carries `x-api-key`, which is the only form the keyed
 * endpoints accept.
 *
 * A key travels on every call, so it goes to an encrypted endpoint or to a local one, and nowhere
 * else.
 */
export function createNodeClient({ url, apiKey }: AztecNodeEndpoint): AztecNode {
  if (!apiKey) {
    return createAztecNodeClient(url);
  }
  if (!isSafeForCredentials(url)) {
    throw new Error(`Refusing to send the Aztec node API key to ${new URL(url).origin}: use https.`);
  }
  return createAztecNodeClient(url, undefined, keyedFetch(apiKey));
}
