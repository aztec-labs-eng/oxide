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
    const methods = (names: string[]) => [...new Set(names)].sort();
    expect(golden.protocol).toBe(1);
    expect(methods(golden.requests.map(line => parseRequest(line).method))).toEqual([...METHOD_NAMES].sort());
    expect(methods(golden.responses.map(r => r.method))).toEqual([...METHOD_NAMES].sort());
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

  it('rejects an outside owner for a withdrawal, which only its owner can initiate', () => {
    const scenario = {
      id: 'a',
      portal: 'dai',
      recovery: 'withdrawal',
      amount: '1',
      recipient: `0x${'1'.repeat(40)}`,
      relayerTip: '0',
    };
    expect(() => parseParams('seed', { scenarios: [scenario] })).not.toThrow();
    expect(() => parseParams('seed', { scenarios: [{ ...scenario, owner: `0x${'2'.repeat(64)}` }] })).toThrow(/owner/);
  });

  it('rejects an underlying that is not an L1 address', () => {
    const params = { l1RpcUrl: 'http://127.0.0.1:8545', l1ChainId: '31337' };
    expect(() =>
      parseParams('start', { ...params, portals: [{ label: 'dai', underlying: `0x${'3'.repeat(40)}` }] }),
    ).not.toThrow();
    expect(() => parseParams('start', { ...params, portals: [{ label: 'dai', underlying: '0x12' }] })).toThrow(
      /underlying/,
    );
  });

  it('rejects a TEE signer key that is not 32 bytes', () => {
    const point = { x: `0x${'4'.repeat(64)}`, y: `0x${'5'.repeat(64)}` };
    const portal = { label: 'dai', teeSigners: [{ publicKey: point, encryptionPublicKey: point }] };
    const params = { l1RpcUrl: 'http://127.0.0.1:8545', l1ChainId: '31337', portals: [portal] };
    expect(() => parseParams('start', params)).not.toThrow();
    const bad = { ...portal, teeSigners: [{ publicKey: { ...point, x: '0x12' }, encryptionPublicKey: point }] };
    expect(() => parseParams('start', { ...params, portals: [bad] })).toThrow(/publicKey/);
  });

  it('rejects an outside owner that is not 32 bytes', () => {
    const params = { scenarios: [{ id: 'a', portal: 'dai', recovery: 'frozen-deposit', amount: '1', owner: '0x12' }] };
    expect(() => parseParams('seed', params)).toThrow(/owner/);
  });

  it('rejects a seed sender that is not 32 bytes', () => {
    const result = { scenarios: [{ id: 'a', owner: `0x${'1'.repeat(64)}`, sender: '0x12' }] };
    expect(() => parseResult('seed', result)).toThrow(/sender/);
  });

  it('drops a result field that it does not know, so a newer runner can add one', () => {
    expect(parseResult('shutdown', { done: true })).toEqual({});
    const freeze = {
      frozenBy: `0x${'1'.repeat(40)}`,
      txHash: `0x${'2'.repeat(64)}`,
      checkpointNumber: '1',
      archiveRoot: `0x${'3'.repeat(64)}`,
    };
    expect(parseResult('freeze', { ...freeze, later: 1 })).toEqual(freeze);
  });

  it('rejects a params field that it does not know', () => {
    expect(() => parseParams('shutdown', { now: true })).toThrow(/shutdown/);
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
