import { afterEach, describe, expect, it } from '@jest/globals';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { createRelayerL1Client } from './flashbots_protect.js';

/**
 * Verified live against https://rpc.flashbots.net/fast: `eth_sendRawTransaction` succeeds, but `eth_call`
 * comes back HTTP 403 `{"code":-32601,"message":"rpc method is not whitelisted"}`. This stand-in only asserts
 * that shape -- it does not model Protect's private-hold, retry-window, or cancellation behavior, which differs
 * between mainnet and Sepolia and isn't exercised here.
 */
function startMockRpcServer(
  respond: (method: string, params: unknown[]) => { result?: unknown; error?: { code: number; message: string } },
): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const { id, jsonrpc, method, params } = JSON.parse(body) as {
        id: number;
        jsonrpc: string;
        method: string;
        params?: unknown[];
      };
      requests.push(method);
      const { result, error } = respond(method, params ?? []);
      res.writeHead(error ? 403 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(error ? { id, jsonrpc, error } : { id, jsonrpc, result }));
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((res, rej) => server.close(err => (err ? rej(err) : res()))),
      });
    });
  });
}

/** Bypasses viem's per-method schema typing to send an arbitrary JSON-RPC call through the client under test. */
async function rawRequest(client: { request: unknown }, method: string, params: unknown[] = []): Promise<unknown> {
  return await (client.request as (args: { method: string; params?: unknown[] }) => Promise<unknown>)({
    method,
    params,
  });
}

const ACCOUNT = privateKeyToAccount(`0x${'11'.repeat(32)}` as Hex);

describe('createRelayerL1Client', () => {
  let readServer: { url: string; requests: string[]; close: () => Promise<void> } | undefined;
  let protectServer: { url: string; requests: string[]; close: () => Promise<void> } | undefined;

  afterEach(async () => {
    await readServer?.close();
    await protectServer?.close();
    readServer = undefined;
    protectServer = undefined;
  });

  it('routes eth_sendRawTransaction to the submission URL and every other call to the read URL', async () => {
    readServer = await startMockRpcServer(() => ({ result: '0x0' }));
    protectServer = await startMockRpcServer(method =>
      method === 'eth_sendRawTransaction'
        ? { result: `0x${'22'.repeat(32)}` }
        : { error: { code: -32601, message: 'rpc method is not whitelisted' } },
    );

    const client = createRelayerL1Client(readServer.url, protectServer.url, ACCOUNT, foundry);

    // A read misrouted to the submission leg throws here (the stand-in 403s it) rather than merely failing
    // the assertions below.
    await rawRequest(client, 'eth_getTransactionCount', [ACCOUNT.address, 'latest']);
    await rawRequest(client, 'eth_estimateGas', [{ to: ACCOUNT.address }]);
    await rawRequest(client, 'eth_call', [{ to: ACCOUNT.address, data: '0x' }, 'latest']);
    await rawRequest(client, 'eth_sendRawTransaction', ['0x00']);

    expect(readServer.requests).toEqual(['eth_getTransactionCount', 'eth_estimateGas', 'eth_call']);
    expect(protectServer.requests).toEqual(['eth_sendRawTransaction']);
  });

  it('sends every call to l1RpcUrl when Flashbots Protect is not configured', async () => {
    readServer = await startMockRpcServer(() => ({ result: '0x0' }));

    const client = createRelayerL1Client(readServer.url, undefined, ACCOUNT, foundry);
    await rawRequest(client, 'eth_sendRawTransaction', ['0x00']);

    expect(readServer.requests).toEqual(['eth_sendRawTransaction']);
  });
});
