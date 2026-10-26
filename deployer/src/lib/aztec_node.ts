import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { type JsonRpcFetch, makeFetch } from '@aztec-labs/foundation/json-rpc/client';

export function deploymentAztecNode(url: string) {
  const apiKey = process.env.AZTEC_NODE_API_KEY?.trim();
  if (!apiKey) return createAztecNodeClient(url);
  const base = makeFetch([1, 2, 3], false);
  const authenticated: JsonRpcFetch = (host, body, headers, noRetry) =>
    base(host, body, { ...headers, 'x-api-key': apiKey }, noRetry);
  return createAztecNodeClient(url, { fetch: authenticated });
}
