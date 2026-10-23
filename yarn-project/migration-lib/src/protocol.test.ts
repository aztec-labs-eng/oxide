import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';

import {
  METHOD_NAMES,
  type MethodName,
  ProtocolError,
  type ProtocolVersion,
  encodeError,
  encodeRequest,
  encodeResult,
  parseParams,
  parseRequest,
  parseResponse,
  parseResult,
} from './protocol.js';

interface Golden {
  protocol: ProtocolVersion;
  requests: string[];
  responses: { method: MethodName; line: string }[];
}

// Every branch carries a copy of these fixtures. A change that breaks one breaks every listed source of its version.
function readGolden(version: ProtocolVersion): Golden {
  const url = new URL(`./fixtures/protocol_v${version}.golden.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Golden;
}

describe.each([1, 2] as const)('protocol v%i golden vectors', version => {
  const golden = readGolden(version);

  it('has a request and a response for every method', () => {
    const methods = (names: string[]) => [...new Set(names)].sort();
    expect(golden.protocol).toBe(version);
    expect(methods(golden.requests.map(line => parseRequest(line).method))).toEqual([...METHOD_NAMES].sort());
    expect(methods(golden.responses.map(r => r.method))).toEqual([...METHOD_NAMES].sort());
  });

  it('sends every request and answers every response in its own version', () => {
    expect(golden.requests.map(line => parseRequest(line).protocol)).toEqual(golden.requests.map(() => version));
    expect(golden.responses.map(({ line }) => parseResponse(line).protocol)).toEqual(
      golden.responses.map(() => version),
    );
  });

  it.each(golden.requests)('parses and re-encodes request %#', line => {
    const request = parseRequest(line);
    expect(encodeRequest(request.protocol, request.id, request.method, request.params)).toBe(line);
  });

  it.each(golden.responses)('parses and re-encodes the $method response', ({ method, line }) => {
    const response = parseResponse(line);
    expect(response.ok).toBe(true);
    if (!response.ok) {
      return;
    }
    const protocol = response.protocol as ProtocolVersion;
    const result = parseResult(protocol, method, response.result);
    expect(encodeResult(protocol, response.id, result)).toBe(line);
  });
});

describe('protocol v1 rejects what it does not understand', () => {
  const hello = '{"protocol":1,"id":1,"method":"hello","params":{}}';

  it('accepts a well-formed request', () => {
    expect(parseRequest(hello)).toEqual({ protocol: 1, id: 1, method: 'hello', params: {} });
  });

  it.each([
    ['an unknown protocol version', '{"protocol":9,"id":1,"method":"hello","params":{}}', /protocol 9/],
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
    expect(() => parseParams(1, 'buildRecovery', params)).toThrow(/recipient/);
  });

  it('rejects an amount with a sign, a fraction or a leading zero', () => {
    for (const amount of ['-1', '1.5', '01', '1e18', '']) {
      const params = { scenarios: [{ id: 'a', portal: 'dai', recovery: 'frozen-notes', amount }] };
      expect(() => parseParams(1, 'seed', params)).toThrow(/amount/);
    }
  });

  it('rejects a recovery kind that this version does not know', () => {
    const params = { scenarios: [{ id: 'a', portal: 'dai', recovery: 'teleport', amount: '1' }] };
    expect(() => parseParams(1, 'seed', params)).toThrow(/recovery/);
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
    expect(() => parseParams(1, 'seed', { scenarios: [scenario] })).not.toThrow();
    expect(() => parseParams(1, 'seed', { scenarios: [{ ...scenario, owner: `0x${'2'.repeat(64)}` }] })).toThrow(
      /owner/,
    );
  });

  it('rejects an underlying that is not an L1 address', () => {
    const params = { l1RpcUrl: 'http://127.0.0.1:8545', l1ChainId: '31337' };
    expect(() =>
      parseParams(1, 'start', { ...params, portals: [{ label: 'dai', underlying: `0x${'3'.repeat(40)}` }] }),
    ).not.toThrow();
    expect(() => parseParams(1, 'start', { ...params, portals: [{ label: 'dai', underlying: '0x12' }] })).toThrow(
      /underlying/,
    );
  });

  it('rejects a TEE signer key that is not 32 bytes', () => {
    const point = { x: `0x${'4'.repeat(64)}`, y: `0x${'5'.repeat(64)}` };
    const portal = { label: 'dai', teeSigners: [{ publicKey: point, encryptionPublicKey: point }] };
    const params = { l1RpcUrl: 'http://127.0.0.1:8545', l1ChainId: '31337', portals: [portal] };
    expect(() => parseParams(1, 'start', params)).not.toThrow();
    const bad = { ...portal, teeSigners: [{ publicKey: { ...point, x: '0x12' }, encryptionPublicKey: point }] };
    expect(() => parseParams(1, 'start', { ...params, portals: [bad] })).toThrow(/publicKey/);
  });

  it('rejects an outside owner that is not 32 bytes', () => {
    const params = { scenarios: [{ id: 'a', portal: 'dai', recovery: 'frozen-deposit', amount: '1', owner: '0x12' }] };
    expect(() => parseParams(1, 'seed', params)).toThrow(/owner/);
  });

  it('rejects a seed sender that is not 32 bytes', () => {
    const result = { scenarios: [{ id: 'a', owner: `0x${'1'.repeat(64)}`, sender: '0x12' }] };
    expect(() => parseResult(1, 'seed', result)).toThrow(/sender/);
  });

  it('drops a result field that it does not know, so a newer runner can add one', () => {
    expect(parseResult(1, 'shutdown', { done: true })).toEqual({});
    const freeze = {
      frozenBy: `0x${'1'.repeat(40)}`,
      txHash: `0x${'2'.repeat(64)}`,
      checkpointNumber: '1',
      archiveRoot: `0x${'3'.repeat(64)}`,
    };
    expect(parseResult(1, 'freeze', { ...freeze, later: 1 })).toEqual(freeze);
  });

  it('rejects a params field that it does not know', () => {
    expect(() => parseParams(1, 'shutdown', { now: true })).toThrow(/shutdown/);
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
    expect(() => parseResult(1, 'hello', result)).toThrow(/oxideCommit/);
  });

  it('round-trips an error response', () => {
    expect(parseResponse(encodeError(1, 3, 'boom'))).toEqual({
      protocol: 1,
      id: 3,
      ok: false,
      error: { message: 'boom' },
    });
  });

  it('rejects a response from a protocol version that it does not speak', () => {
    expect(() => parseResponse('{"protocol":9,"id":1,"ok":true,"result":{}}')).toThrow(/protocol 9/);
  });

  it('rejects an executorCall, which version 1 does not have', () => {
    const params = {
      id: 'dai-frozen-notes',
      recipient: `0x${'1'.repeat(40)}`,
      relayerTip: '0',
      tipRecipient: `0x${'2'.repeat(40)}`,
    };
    expect(() => parseParams(1, 'buildRecovery', params)).not.toThrow();
    const executorCall = { executor: `0x${'3'.repeat(40)}`, userPayload: '0x00' };
    expect(() => parseParams(1, 'buildRecovery', { ...params, executorCall })).toThrow(/executorCall/);
  });
});

describe('protocol v2', () => {
  const tipRecipient = `0x${'2'.repeat(40)}`;
  const executorCall = { executor: `0x${'3'.repeat(40)}`, userPayload: `0x${'ab'.repeat(64)}` };
  const hello = {
    protocol: 1,
    oxideCommit: 'a'.repeat(40),
    aztecVersion: '6.0.0',
    migrationKinds: ['inter-rollup'],
    recoveryKinds: ['frozen-notes'],
    maxNotesPerRefund: 10,
    readPaths: ['live-node'],
  };

  it('accepts buildRecovery with either a recipient and a tip, or an executorCall', () => {
    const plain = { id: 'dai-frozen-notes', recipient: `0x${'1'.repeat(40)}`, relayerTip: '5', tipRecipient };
    expect(parseParams(2, 'buildRecovery', plain)).toEqual(plain);
    const direct = { id: 'dai-frozen-notes-direct', tipRecipient, executorCall };
    expect(parseParams(2, 'buildRecovery', direct)).toEqual(direct);
  });

  it.each([
    ['neither a recipient nor an executorCall', { id: 'a', tipRecipient }],
    ['a recipient with no tip', { id: 'a', tipRecipient, recipient: `0x${'1'.repeat(40)}` }],
    ['an executorCall with a recipient', { id: 'a', tipRecipient, executorCall, recipient: `0x${'1'.repeat(40)}` }],
    ['an executorCall with a tip', { id: 'a', tipRecipient, executorCall, relayerTip: '0' }],
  ])('rejects buildRecovery params with %s', (_, params) => {
    expect(() => parseParams(2, 'buildRecovery', params)).toThrow(/either recipient and relayerTip, or executorCall/);
  });

  it('rejects an executorCall with a malformed executor or payload', () => {
    const params = { id: 'a', tipRecipient };
    expect(() =>
      parseParams(2, 'buildRecovery', { ...params, executorCall: { ...executorCall, executor: '0x12' } }),
    ).toThrow(/executor/);
    expect(() =>
      parseParams(2, 'buildRecovery', { ...params, executorCall: { ...executorCall, userPayload: '0xABC' } }),
    ).toThrow(/userPayload/);
    expect(() => parseParams(2, 'buildRecovery', { ...params, executorCall: { ...executorCall, extra: 1 } })).toThrow(
      /executorCall/,
    );
  });

  it('requires the executor and the user payload in a buildRecovery result', () => {
    const result = {
      operations: [{ target: `0x${'4'.repeat(40)}`, payoutToken: `0x${'5'.repeat(40)}`, calldata: '0x01' }],
      recovery: 'frozen-deposit',
      amount: '1',
      tipRecipient,
    };
    expect(() => parseResult(2, 'buildRecovery', result)).toThrow(/executor/);
    const full = { ...result, executor: executorCall.executor, userPayload: executorCall.userPayload };
    expect(parseResult(2, 'buildRecovery', full)).toEqual(full);
  });

  it('names the version of the exchange in a hello result', () => {
    expect(parseResult(2, 'hello', { ...hello, protocol: 2 })).toEqual({ ...hello, protocol: 2 });
    expect(() => parseResult(2, 'hello', hello)).toThrow(/protocol/);
    expect(() => parseResult(1, 'hello', { ...hello, protocol: 2 })).toThrow(/protocol/);
  });
});
