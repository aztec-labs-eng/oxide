import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { PimlicoClient } from './pimlico_client.js';
import { UpstreamError } from './upstream_error.js';

const USER_OP_HASH = `0x${'11'.repeat(32)}` as const;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('PimlicoClient', () => {
  const client = new PimlicoClient({ url: 'https://pimlico.invalid/rpc' });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns the result of a successful call', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ jsonrpc: '2.0', id: 1, result: null }));
    await expect(client.getUserOperationReceipt(USER_OP_HASH)).resolves.toBeNull();
  });

  test.each<[string, UpstreamError['kind'], () => Promise<Response>]>([
    [
      'a JSON-RPC error',
      'rejected',
      () => Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32500, message: 'AA23 reverted' } })),
    ],
    ['a non-2xx status', 'unavailable', () => Promise.resolve(new Response('invalid api key', { status: 401 }))],
    ['a body that is not JSON', 'unavailable', () => Promise.resolve(new Response('<html>', { status: 200 }))],
    ['a failed connection', 'unavailable', () => Promise.reject(new TypeError('fetch failed'))],
  ])('treats %s as %s', async (_cause, kind, respond) => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(respond);
    const err = await client.getUserOperationReceipt(USER_OP_HASH).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).kind).toBe(kind);
    expect((err as UpstreamError).message).toMatch(/^pimlico eth_getUserOperationReceipt → /);
  });
});
