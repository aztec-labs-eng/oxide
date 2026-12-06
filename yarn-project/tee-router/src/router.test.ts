import { getTelemetry } from '@oxide/telemetry';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Server, createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ByteBudget } from './byte_budget.js';
import { Router } from './router.js';
import { type RequestResult, RouterTelemetry } from './router_telemetry.js';
import type { TargetRegistry } from './target_registry.js';

// End-to-end through real sockets, because the completion-recording bugs live in stream/event
// interactions (e.g. res 'close' fires on normal completion too) that stubs cannot reproduce.
describe('Router request completion', () => {
  let upstream: Server;
  let routerServer: Server;
  let completions: RequestResult[];
  let completed: Promise<RequestResult>;

  beforeEach(async () => {
    upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/octet-stream');
        res.end('ok');
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, resolve));
    const { port } = upstream.address() as AddressInfo;
    const target = { teeAddress: '0xabc', ip: '127.0.0.1', port, draining: false };

    const registry = {
      ready: () => true,
      resolve: () => target,
      routable: () => [target],
      ageMs: () => 0,
    } as unknown as TargetRegistry;
    const budget = { reserve: () => Promise.resolve({ allowed: true, settle: () => {} }) } as unknown as ByteBudget;

    const telemetry = new RouterTelemetry(getTelemetry());
    completions = [];
    let resolveCompleted: (result: RequestResult) => void;
    completed = new Promise<RequestResult>(resolve => (resolveCompleted = resolve));
    jest.spyOn(telemetry, 'requestCompleted').mockImplementation(result => {
      completions.push(result);
      resolveCompleted(result);
    });

    const router = new Router(registry, { timeoutMs: 5000, connectTimeoutMs: 1000, budget, telemetry });
    routerServer = createServer((req, res) => void router.handle(req, res));
    await new Promise<void>(resolve => routerServer.listen(0, resolve));
  });

  afterEach(async () => {
    await new Promise(resolve => routerServer.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
  });

  it('records success exactly once for a relayed response and echoes the request ID', async () => {
    const { port } = routerServer.address() as AddressInfo;
    const response = await new Promise<{ status: number; body: string; requestId?: string }>((resolve, reject) => {
      const req = request(
        { port, path: '/rpc', method: 'POST', headers: { 'x-request-id': 'test-request-0001' } },
        res => {
          let body = '';
          res.on('data', chunk => (body += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode!, body, requestId: res.headers['x-request-id'] as string }),
          );
        },
      );
      req.once('error', reject);
      req.end('payload');
    });
    const result = await completed;

    expect(response).toEqual({ status: 200, body: 'ok', requestId: 'test-request-0001' });
    expect(result).toEqual({ route: '/rpc', status: 200, outcome: 'success' });
    expect(completions).toHaveLength(1);
  });

  it('records client_aborted when the client disconnects before the response', async () => {
    // The upstream never answers this one, so the disconnect is the only way the exchange can end.
    upstream.removeAllListeners('request');
    upstream.on('request', () => {});

    const { port } = routerServer.address() as AddressInfo;
    const req = request({ port, path: '/rpc', method: 'POST', headers: { 'content-length': '7' } });
    req.on('error', () => {});
    req.write('payload');
    setTimeout(() => req.destroy(), 100);
    const result = await completed;

    expect(result).toEqual({ route: '/rpc', status: 499, outcome: 'client_aborted' });
    expect(completions).toHaveLength(1);
  });
});
