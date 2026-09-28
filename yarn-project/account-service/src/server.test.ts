import { type PackedUserOperation, userOpToJson } from '@oxide/l1-contracts';
import { getTelemetry } from '@oxide/telemetry';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
  type AccountServiceOperation,
  type AccountServiceOutcome,
  AccountServiceTelemetry,
} from './account_service_telemetry.js';
import { HttpError } from './http_error.js';
import { type RunningServer, startServer } from './server.js';
import { type BundlerService, bundlerRouter } from './services/bundler/index.js';
import { type DomainSignerService, domainRouter } from './services/domain/index.js';
import { type PaymasterService, paymasterRouter } from './services/paymaster/index.js';
import { UpstreamError } from './upstream_error.js';

const ZERO_32 = `0x${'00'.repeat(32)}` as const;

const op: PackedUserOperation = {
  sender: '0x1111111111111111111111111111111111111111',
  nonce: 7n,
  initCode: '0x',
  callData: '0xdead',
  accountGasLimits: ZERO_32,
  preVerificationGas: 200_000n,
  gasFees: ZERO_32,
  paymasterAndData: '0x',
  signature: '0x',
};

const SIGN_BODY = { nameHash: `0x${'22'.repeat(32)}`, userAddress: `0x${'33'.repeat(20)}` };

/** Each POST route, a body that it accepts, and the operation that it records. */
const ROUTES: [string, unknown, AccountServiceOperation][] = [
  ['/bundler/bundle', { userOp: userOpToJson(op) }, 'bundle'],
  ['/bundler/receipt', { userOpHash: `0x${'11'.repeat(32)}` }, 'receipt'],
  ['/paymaster/sponsor', { userOp: userOpToJson(op) }, 'sponsor'],
  ['/domain/sign', SIGN_BODY, 'sign_name'],
];

describe('account service request metrics', () => {
  let server: RunningServer;
  let recorded: { operation: AccountServiceOperation; outcome: AccountServiceOutcome }[];
  /** Every stub operation awaits this first, so a test chooses between a result and a failure. */
  let answer: () => Promise<void>;

  beforeEach(async () => {
    recorded = [];
    answer = () => Promise.resolve();
    const telemetry = new AccountServiceTelemetry(getTelemetry());
    jest.spyOn(telemetry, 'requestCompleted').mockImplementation((operation, outcome) => {
      recorded.push({ operation, outcome });
    });
    const bundler: BundlerService = {
      name: 'bundler',
      getRouter: () => bundlerRouter(bundler),
      getInfo: () => ({}),
      bundle: async () => {
        await answer();
        return { userOpHash: ZERO_32 };
      },
      getReceipt: async () => {
        await answer();
        return null;
      },
    };
    const paymaster: PaymasterService = {
      name: 'paymaster',
      getRouter: () => paymasterRouter(paymaster),
      getInfo: () => ({}),
      sponsor: async () => {
        await answer();
        return {
          accountGasLimits: ZERO_32,
          preVerificationGas: 1n,
          gasFees: ZERO_32,
          paymasterAndData: '0x',
          validUntil: 0n,
          validAfter: 0n,
        };
      },
    };
    const domain = {
      name: 'domain',
      getRouter: () => domainRouter(domain),
      getInfo: () => ({}),
      signName: async () => {
        await answer();
        return { signature: '0x', nonce: 1n, deadline: 2n };
      },
    } as unknown as DomainSignerService;
    server = await startServer([bundler, paymaster, domain], { httpHost: '127.0.0.1', httpPort: 0 }, telemetry);
  });

  afterEach(async () => {
    server.server.closeAllConnections();
    await server.close();
  });

  function send(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    return fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal,
    });
  }

  /** Each record lands when its response closes, which can be just after the client reads the reply. */
  async function recordsAfter(count: number) {
    for (let attempt = 0; attempt < 400 && recorded.length < count; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return recorded;
  }

  test.each(ROUTES)('POST %s records its operation', async (path, body, operation) => {
    expect((await send('POST', path, body)).status).toBe(200);
    expect(await recordsAfter(1)).toEqual([{ operation, outcome: 'success' }]);
  });

  test.each<[string, Error, number, AccountServiceOutcome]>([
    ['a client error', new HttpError(404, 'no such name'), 404, 'invalid_request'],
    [
      'a refusal from Pimlico',
      new UpstreamError('rejected', 'pimlico → -32500: AA23 reverted'),
      500,
      'upstream_rejected',
    ],
    ['a Pimlico outage', new UpstreamError('unavailable', 'pimlico → HTTP 503'), 500, 'upstream_unavailable'],
    ['a server error', new HttpError(502, 'bad gateway'), 502, 'internal_error'],
    ['any other error', new Error('boom'), 500, 'internal_error'],
  ])('records %s as its outcome', async (_cause, err, status, outcome) => {
    answer = () => Promise.reject(err);
    expect((await send('POST', '/domain/sign', SIGN_BODY)).status).toBe(status);
    expect(await recordsAfter(1)).toEqual([{ operation: 'sign_name', outcome }]);
  });

  test('records a body that fails validation as invalid_request', async () => {
    expect((await send('POST', '/domain/sign', {})).status).toBe(400);
    expect(await recordsAfter(1)).toEqual([{ operation: 'sign_name', outcome: 'invalid_request' }]);
  });

  test('records a request that the client abandons as client_aborted', async () => {
    let reached!: () => void;
    const handlerReached = new Promise<void>(resolve => (reached = resolve));
    answer = () => {
      reached();
      return new Promise<void>(() => {});
    };
    const controller = new AbortController();
    const request = send('POST', '/domain/sign', SIGN_BODY, controller.signal).catch(() => undefined);
    await handlerReached;
    controller.abort();
    await request;
    expect(await recordsAfter(1)).toEqual([{ operation: 'sign_name', outcome: 'client_aborted' }]);
  });

  test('records nothing for health, info, unknown routes, or JSON that fails to parse', async () => {
    await (await send('GET', '/health')).text();
    await (await send('GET', '/domain/info')).text();
    await (await send('POST', '/domain/unknown', {})).text();
    await (await send('POST', '/domain/sign', '{')).text();
    expect((await send('POST', '/domain/sign', SIGN_BODY)).status).toBe(200);
    expect(await recordsAfter(1)).toEqual([{ operation: 'sign_name', outcome: 'success' }]);
  });
});
