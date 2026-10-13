import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';

import {
  METHOD_NAMES,
  type MethodName,
  ProtocolError,
  encodeError,
  encodeRequest,
  encodeResult,
  parseParams,
  parseRequest,
  parseResponse,
  parseResult,
} from './protocol.js';

// Every branch carries a copy of this fixture. A change that breaks it breaks every listed source of this version.
const golden = JSON.parse(readFileSync(new URL('./fixtures/protocol_v1.golden.json', import.meta.url), 'utf8')) as {
  protocol: number;
  requests: string[];
  responses: { method: MethodName; line: string }[];
};

describe('protocol v1 golden vectors', () => {
  it('has a request and a response for every method', () => {
    expect(golden.protocol).toBe(1);
    expect(golden.requests.map(line => parseRequest(line).method).sort()).toEqual([...METHOD_NAMES].sort());
    expect(golden.responses.map(r => r.method).sort()).toEqual([...METHOD_NAMES].sort());
  });

  it.each(golden.requests)('parses and re-encodes request %#', line => {
    const request = parseRequest(line);
    expect(encodeRequest(request.id, request.method, request.params)).toBe(line);
  });

  it.each(golden.responses)('parses and re-encodes the $method response', ({ method, line }) => {
    const response = parseResponse(line);
    expect(response.ok).toBe(true);
    if (!response.ok) {
      return;
    }
    const result = parseResult(method, response.result);
    expect(encodeResult(response.id, result)).toBe(line);
  });
});

describe('protocol v1 rejects what it does not understand', () => {
  const hello = '{"protocol":1,"id":1,"method":"hello","params":{}}';

  it('accepts a well-formed request', () => {
    expect(parseRequest(hello)).toEqual({ protocol: 1, id: 1, method: 'hello', params: {} });
  });

  it.each([
    ['another protocol version', '{"protocol":2,"id":1,"method":"hello","params":{}}', /protocol 2/],
    ['an unknown method', '{"protocol":1,"id":1,"method":"teleport","params":{}}', /unknown method "teleport"/],
    ['an unknown envelope field', '{"protocol":1,"id":1,"method":"hello","params":{},"x":1}', /envelope/],
    ['an unknown params field', '{"protocol":1,"id":1,"method":"hello","params":{"x":1}}', /params of hello/],
    ['a missing params field', '{"protocol":1,"id":1,"method":"freeze","params":{}}', /portal/],
    ['a negative id', '{"protocol":1,"id":-1,"method":"hello","params":{}}', /envelope/],
    ['text that is not JSON', 'hello', /not JSON/],
  ])('rejects %s', (_, line, message) => {
    expect(() => parseRequest(line)).toThrow(ProtocolError);
    expect(() => parseRequest(line)).toThrow(message);
  });

  it('rejects a mixed-case or short address', () => {
    const params = {
      id: 'dai-frozen-notes',
      recipient: '0x1234',
      relayerTip: '1',
      tipRecipient: `0x${'1'.repeat(40)}`,
    };
    expect(() => parseParams('buildRecovery', params)).toThrow(/recipient/);
  });

  it('rejects an amount with a sign, a fraction or a leading zero', () => {
    for (const amount of ['-1', '1.5', '01', '1e18', '']) {
      const params = { scenarios: [{ id: 'a', portal: 'dai', recovery: 'frozen-notes', amount }] };
      expect(() => parseParams('seed', params)).toThrow(/amount/);
    }
  });

  it('rejects a recovery kind that this version does not know', () => {
    const params = { scenarios: [{ id: 'a', portal: 'dai', recovery: 'teleport', amount: '1' }] };
    expect(() => parseParams('seed', params)).toThrow(/recovery/);
  });

  it('rejects a result with an extra field', () => {
    expect(() => parseResult('shutdown', { done: true })).toThrow(/shutdown/);
  });

  it('rejects a branch name where a commit belongs', () => {
    const result = {
      protocol: 1,
      oxideCommit: 'main',
      aztecVersion: '5.2.0',
      migrationKinds: ['inter-rollup'],
      recoveryKinds: [],
      maxNotesPerRefund: 10,
      readPaths: ['live-node'],
    };
    expect(() => parseResult('hello', result)).toThrow(/oxideCommit/);
  });

  it('round-trips an error response', () => {
    expect(parseResponse(encodeError(3, 'boom'))).toEqual({
      protocol: 1,
      id: 3,
      ok: false,
      error: { message: 'boom' },
    });
  });

  it('rejects a response from another protocol version', () => {
    expect(() => parseResponse('{"protocol":2,"id":1,"ok":true,"result":{}}')).toThrow(/protocol 2/);
  });
});
