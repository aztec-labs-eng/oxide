import { describe, expect, it, jest } from '@jest/globals';
import { type Hex, decodeFunctionData, parseAbi } from 'viem';
import { namehash } from 'viem/ens';

import {
  type RequestResult,
  encodeResolveCallData,
  percentile,
  resolveRequestPath,
  runOpenLoop,
  summarize,
} from './resolver_load.js';

// The gateway's own decoders (gateway.ts) — the harness request must round-trip through these.
const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);
const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

function decodeNameHash(callData: Hex): Hex {
  const { args } = decodeFunctionData({ abi: RESOLVE_ABI, data: callData });
  const inner = args[1] as Hex;
  return decodeFunctionData({ abi: ADDR_RESOLVER_ABI, data: inner }).args[0] as Hex;
}

describe('encodeResolveCallData', () => {
  it('round-trips to the queried nameHash via the gateway decoder', () => {
    const name = 'loadtest-3.oxidedev.eth';
    expect(decodeNameHash(encodeResolveCallData(name))).toBe(namehash(name));
  });
});

describe('resolveRequestPath', () => {
  it('is /{sender}/{data}.json with the registry as sender', () => {
    const registry = '0x1111111111111111111111111111111111111111';
    const path = resolveRequestPath(registry, 'a.oxidedev.eth');
    expect(path.startsWith(`/${registry}/`)).toBe(true);
    expect(path.endsWith('.json')).toBe(true);
    expect(decodeNameHash(path.slice(registry.length + 2, -'.json'.length) as Hex)).toBe(namehash('a.oxidedev.eth'));
  });
});

describe('runOpenLoop', () => {
  it('issues on the wall-clock schedule regardless of how slow responses are', async () => {
    // Virtual clock: sleep jumps time forward, so a 10s response cannot delay the next send.
    let clock = 0;
    const sent: number[] = [];
    const fetchMock = jest.fn(async () => {
      sent.push(clock);
      await new Promise(r => setImmediate(r));
      return new Response('{}', { status: 200 });
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      await runOpenLoop({
        base: 'https://gateway.test',
        registry: '0x1111111111111111111111111111111111111111',
        names: ['a.oxidedev.eth', 'b.oxidedev.eth'],
        ratePerSec: 2,
        durationMs: 2_000,
        now: () => clock,
        sleep: ms => {
          clock += ms;
          return Promise.resolve();
        },
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    // 2 rps for 2s = 4 sends, one every 500ms of virtual time.
    expect(sent).toEqual([0, 500, 1000, 1500]);
  });
});

describe('percentile', () => {
  it('handles empty and picks the expected rank', () => {
    expect(percentile([], 50)).toBe(0);
    const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(xs, 50)).toBe(60);
    expect(percentile(xs, 90)).toBe(100);
    expect(percentile(xs, 100)).toBe(100);
  });
});

describe('summarize', () => {
  it('computes rps and percentiles over successful requests only', () => {
    const results: RequestResult[] = [
      { ts: 0, name: 'a', status: 200, ms: 100 },
      { ts: 0, name: 'b', status: 200, ms: 300 },
      { ts: 0, name: 'c', status: 429, ms: 5, error: 'rate limit exceeded' },
      { ts: 0, name: 'd', status: 504, ms: 30000, error: 'timeout' },
    ];
    const s = summarize(results, 2000);
    expect(s.total).toBe(4);
    expect(s.ok).toBe(2);
    expect(s.rps).toBeCloseTo(1); // 2 ok / 2s
    expect(s.min).toBe(100);
    expect(s.max).toBe(300);
    expect(s.statuses).toEqual({ 200: 2, 429: 1, 504: 1 });
  });
});
