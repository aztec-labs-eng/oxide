import { describe, expect, it } from '@jest/globals';

import { BodyTooLargeError } from './request_utils.js';
import { ConnectTimeoutError, type UpstreamErrorContext, classifyUpstreamError } from './upstream_error.js';

const BASE: UpstreamErrorContext = {
  headersSent: false,
  responseDestroyed: false,
  clientGone: false,
  timedOut: false,
  sentStatus: 200,
  timeoutMs: 190_000,
};

describe('classifyUpstreamError', () => {
  const cases: [string, unknown, Partial<UpstreamErrorContext>, Record<string, unknown>][] = [
    [
      'streamed body over the frame cap answers 413',
      new BodyTooLargeError('request body too large: 9 > 8'),
      {},
      { action: 'respond', status: 413, outcome: 'request_too_large', failureKind: 'request_too_large' },
    ],
    [
      'client abort mid-response destroys without an upstream failure',
      new Error('aborted'),
      { headersSent: true, clientGone: true },
      { action: 'destroy', status: 200, outcome: 'client_aborted', failureKind: undefined },
    ],
    [
      'upstream break mid-response is a stream error',
      new Error('socket hang up'),
      { headersSent: true },
      { action: 'destroy', status: 200, outcome: 'tee_unreachable', failureKind: 'stream_error' },
    ],
    [
      'client abort before a response lands as 499',
      new Error('premature close'),
      { clientGone: true },
      { action: 'destroy', status: 499, outcome: 'client_aborted', failureKind: undefined },
    ],
    [
      'overall timeout answers 502 with request_timeout',
      new Error('aborted'),
      { timedOut: true },
      { action: 'respond', status: 502, outcome: 'tee_unreachable', failureKind: 'request_timeout' },
    ],
    [
      'connect timeout answers 502 with connect_timeout',
      new ConnectTimeoutError('connect timeout after 10000ms'),
      {},
      { action: 'respond', status: 502, outcome: 'tee_unreachable', failureKind: 'connect_timeout' },
    ],
    [
      'any other pre-response error answers 502 with connection_error',
      new Error('connect ECONNREFUSED'),
      {},
      { action: 'respond', status: 502, outcome: 'tee_unreachable', failureKind: 'connection_error' },
    ],
    [
      'oversize after headers cannot answer and destroys as a stream error',
      new BodyTooLargeError('request body too large: 9 > 8'),
      { headersSent: true },
      { action: 'destroy', status: 200, outcome: 'tee_unreachable', failureKind: 'stream_error' },
    ],
  ];

  it.each(cases)('%s', (_name, err, ctx, expected) => {
    expect(classifyUpstreamError(err, { ...BASE, ...ctx })).toMatchObject(expected);
  });
});
