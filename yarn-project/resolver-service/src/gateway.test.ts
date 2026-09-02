import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';

import { describe, expect, it } from '@jest/globals';
import type { IncomingMessage } from 'node:http';
import { type Address, type Hex, type PublicClient, encodeFunctionData, parseAbi } from 'viem';

import type { ProxyKind, ResolverConfig, ResolverMode } from './config.js';
import {
  type GatewayDeps,
  type IssueResolution,
  type RunningGateway,
  computeResolveResponse,
  decodeNameHash,
  parseRequest,
  redactInfuraKeys,
  startGateway,
} from './gateway.js';
import { InMemoryProofJobQueue } from './proof_job_queue.js';
import type { RateLimiter } from './rate_limiter.js';
import type { NameRegistration } from './registry_reads.js';
import { contextHash } from './resolution_context.js';
import type { ResolutionRecord, ResolverStore } from './resolver_store.js';
import { record as resolutionRecord } from './test_helpers.js';

const SIPA_RESOLVER = '0x00000000000000000000000000000000000000aa';
const OLD_SIPA_RESOLVER = '0x00000000000000000000000000000000000000ab';
const REGISTRY_ADDRESS = '0x00000000000000000000000000000000000000cc';
const USER_ADDRESS = '0x00000000000000000000000000000000000000dd';
const NAME_HASH = '0x00000000000000000000000000000000000000000000000000000000deadbeef' as Hex;
const RESOLVE_RESPONSE = '0x1234' as Hex;

/** A well-formed CCIP `resolve(name, addr(node))` calldata blob for NAME_HASH. */
function resolveCallData(): Hex {
  const inner = encodeFunctionData({
    abi: parseAbi(['function addr(bytes32 node) view returns (address)']),
    functionName: 'addr',
    args: [NAME_HASH],
  });
  return encodeFunctionData({
    abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
    functionName: 'resolve',
    args: ['0x6f78696465' as Hex, inner],
  });
}

function fakeGet(url: string): IncomingMessage {
  return { method: 'GET', url } as IncomingMessage;
}

function fakePost(body: string): IncomingMessage {
  const req = {
    method: 'POST',
    url: '/',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8');
    },
  };
  return req as unknown as IncomingMessage;
}

describe('parseRequest', () => {
  it('parses the EIP-3668 GET form and strips the .json suffix', async () => {
    const parsed = await parseRequest(fakeGet(`/${SIPA_RESOLVER}/0xdata.json`));
    expect(parsed).toEqual({ sender: SIPA_RESOLVER, data: '0xdata' });
  });

  it('rejects GETs without exactly {sender}/{data}', async () => {
    await expect(parseRequest(fakeGet('/only-one'))).rejects.toMatchObject({ status: 400 });
    await expect(parseRequest(fakeGet('/a/b/c'))).rejects.toMatchObject({ status: 400 });
  });

  it('parses the POST form and rejects malformed bodies', async () => {
    const parsed = await parseRequest(fakePost(JSON.stringify({ sender: SIPA_RESOLVER, data: '0xdata' })));
    expect(parsed).toEqual({ sender: SIPA_RESOLVER, data: '0xdata' });
    await expect(parseRequest(fakePost(JSON.stringify({ sender: SIPA_RESOLVER })))).rejects.toMatchObject({
      status: 400,
    });
  });

  it('rejects other methods', async () => {
    await expect(parseRequest({ method: 'PUT', url: '/' } as IncomingMessage)).rejects.toMatchObject({ status: 405 });
  });
});

describe('decodeNameHash', () => {
  it('recovers the nameHash from the wrapped addr(node) call', () => {
    expect(decodeNameHash(resolveCallData())).toBe(NAME_HASH);
  });

  it('throws on junk calldata', () => {
    expect(() => decodeNameHash('0xdeadbeef')).toThrow();
  });
});

describe('redactInfuraKeys', () => {
  it('redacts every URL-shaped token mentioning infura and leaves other text alone', () => {
    const msg =
      'first https://mainnet.infura.io/v3/0123456789abcdefABCDEF0123456789 then ' +
      'wss://sepolia.INFURA.io/ws/v3/whatever?secret=x done';
    expect(redactInfuraKeys(msg)).toBe('first <infura-url> then <infura-url> done');
    expect(redactInfuraKeys('name not registered: 0xdeadbeef')).toBe('name not registered: 0xdeadbeef');
  });

  it('leaves prose that merely mentions infura untouched', () => {
    expect(redactInfuraKeys('Infura returned 429, retry later')).toBe('Infura returned 429, retry later');
    expect(redactInfuraKeys('rate limited by infura.')).toBe('rate limited by infura.');
  });
});

type RoundTrip = {
  gateway: RunningGateway;
  limiterCalls: { ip: string; nameHash: string }[];
  url: string;
};

async function startStubbedGateway(opts: {
  mode?: ResolverMode;
  proxyKind?: ProxyKind;
  allow?: (ip: string, nameHash: string) => boolean | Promise<boolean>;
  heartbeat?: Date;
  heartbeatReads?: { count: number };
  now?: () => Date;
  resolve?: GatewayDeps['resolve'];
  /** What the stubbed registry's `latestResolver` returns; defaults to SIPA_RESOLVER. */
  latestResolver?: string;
  /** The resolver module stamped on the resolved user's record; defaults to SIPA_RESOLVER. */
  userResolver?: string;
}): Promise<RoundTrip> {
  const limiterCalls: RoundTrip['limiterCalls'] = [];
  const rateLimiter: RateLimiter = {
    allow: (ip, nameHash) => {
      limiterCalls.push({ ip, nameHash });
      return opts.allow ? opts.allow(ip, nameHash) : true;
    },
  };
  const store = {
    getWatcherHeartbeat: () => {
      if (opts.heartbeatReads) {
        opts.heartbeatReads.count++;
      }
      return Promise.resolve(opts.heartbeat);
    },
  } as unknown as ResolverStore;
  const config = {
    mode: opts.mode ?? 'gateway',
    proxyKind: opts.proxyKind ?? ((opts.mode ?? 'gateway') === 'gateway' ? 'apigw' : 'none'),
    accountRegistryAddress: EthAddress.fromString(REGISTRY_ADDRESS),
    httpHost: '127.0.0.1',
    httpPort: 0,
    pollIntervalMs: 1000,
  } as ResolverConfig;

  // The sender check reads `latestResolver`, then falls back to the resolved user's stamped `resolver`.
  const publicClient = {
    readContract: ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'latestResolver':
          return Promise.resolve(opts.latestResolver ?? SIPA_RESOLVER);
        case 'userByNameHash':
          return Promise.resolve(USER_ADDRESS);
        case 'getUser':
          return Promise.resolve({ resolver: opts.userResolver ?? SIPA_RESOLVER });
        default:
          return Promise.reject(new Error(`unexpected readContract: ${functionName}`));
      }
    },
  } as unknown as PublicClient;

  const gateway = await startGateway(config, store, rateLimiter, publicClient, {
    resolve: opts.resolve ?? (() => Promise.resolve({ response: RESOLVE_RESPONSE, outcome: 'success' as const })),
    now: opts.now ?? (() => HEARTBEAT),
  });
  return { gateway, limiterCalls, url: `http://127.0.0.1:${gateway.port}` };
}

const HEARTBEAT = new Date('2026-08-22T12:34:56.789Z');

describe('gateway HTTP round-trip', () => {
  it('serves /health without touching the limiter or store', async () => {
    const t = await startStubbedGateway({ heartbeat: HEARTBEAT });
    try {
      const res = await fetch(`${t.url}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
      expect(t.limiterCalls).toEqual([]);
    } finally {
      await t.gateway.close();
    }
  });

  it('answers the GET and POST forms with the resolve response', async () => {
    const t = await startStubbedGateway({ heartbeat: HEARTBEAT });
    try {
      const get = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(get.status).toBe(200);
      expect(await get.json()).toEqual({ data: RESOLVE_RESPONSE });

      const post = await fetch(t.url, {
        method: 'POST',
        body: JSON.stringify({ sender: SIPA_RESOLVER, data: resolveCallData() }),
      });
      expect(post.status).toBe(200);
      expect(await post.json()).toEqual({ data: RESOLVE_RESPONSE });
      expect(t.limiterCalls.map(c => c.nameHash)).toEqual([NAME_HASH, NAME_HASH]);
    } finally {
      await t.gateway.close();
    }
  });

  it('accepts the module stamped on the resolved record, so records pinned to an old module keep resolving', async () => {
    const t = await startStubbedGateway({ heartbeat: HEARTBEAT, userResolver: OLD_SIPA_RESOLVER });
    try {
      const res = await fetch(`${t.url}/${OLD_SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: RESOLVE_RESPONSE });
    } finally {
      await t.gateway.close();
    }
  });

  it('rejects an unexpected sender with 400 and other methods with 405', async () => {
    const t = await startStubbedGateway({ heartbeat: HEARTBEAT });
    try {
      const badSender = '0x00000000000000000000000000000000000000bb';
      const res = await fetch(`${t.url}/${badSender}/${resolveCallData()}.json`);
      expect(res.status).toBe(400);

      const put = await fetch(t.url, { method: 'PUT' });
      expect(put.status).toBe(405);
    } finally {
      await t.gateway.close();
    }
  });

  it('redacts Infura URLs from error bodies while keeping the message reportable', async () => {
    // A viem transport error carries the full RPC URL; the key must come out, the rest must survive so users can
    // report what actually failed.
    const key = 'aaaabbbbccccddddeeeeffff00001111';
    const t = await startStubbedGateway({
      heartbeat: HEARTBEAT,
      resolve: () =>
        Promise.reject(new Error(`HTTP request failed.\nStatus: 429\nURL: https://mainnet.infura.io/v3/${key}`)),
    });
    try {
      const res = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).not.toContain(key);
      expect((JSON.parse(body) as { message: string }).message).toContain('Status: 429\nURL: <infura-url>');
    } finally {
      await t.gateway.close();
    }
  });

  it('returns 429 when the limit is exceeded', async () => {
    const t = await startStubbedGateway({ heartbeat: HEARTBEAT, allow: () => false });
    try {
      const res = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(res.status).toBe(429);
    } finally {
      await t.gateway.close();
    }
  });

  it('fails closed with 503 when the limiter is unavailable', async () => {
    const t = await startStubbedGateway({
      heartbeat: HEARTBEAT,
      allow: () => Promise.reject(new Error('connection refused')),
    });
    try {
      const res = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ message: 'rate limiter unavailable' });
    } finally {
      await t.gateway.close();
    }
  });

  it('requires a recent watcher heartbeat on every resolution', async () => {
    const heartbeatReads = { count: 0 };
    let now = HEARTBEAT.getTime();
    let heartbeat: Date | undefined;
    const t = await startStubbedGateway({
      heartbeatReads,
      now: () => new Date(now),
      get heartbeat() {
        return heartbeat;
      },
    });
    try {
      const before = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(before.status).toBe(503);
      expect(await before.json()).toEqual({ message: 'watcher unavailable' });

      heartbeat = HEARTBEAT;
      const after = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(after.status).toBe(200);

      now += 10_001;
      const stale = await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`);
      expect(stale.status).toBe(503);
      expect(await stale.json()).toEqual({ message: 'watcher unavailable' });
      expect(heartbeatReads.count).toBe(3);
    } finally {
      await t.gateway.close();
    }
  });

  it('rate-limits by the proxy-appended (last) X-Forwarded-For entry when a proxy is trusted', async () => {
    const t = await startStubbedGateway({ mode: 'gateway', heartbeat: HEARTBEAT });
    try {
      // A spoofer controls every entry but the last one, which the trusted proxy hop appended. Both requests must
      // therefore land in the same bucket rather than minting a fresh allowance each time.
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: { 'x-forwarded-for': '6.6.6.6, 9.9.9.9' },
      });
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: { 'x-forwarded-for': '7.7.7.7, 9.9.9.9' },
      });
      expect(t.limiterCalls.map(c => c.ip)).toEqual(['9.9.9.9', '9.9.9.9']);
    } finally {
      await t.gateway.close();
    }
  });

  it('tolerates odd X-Forwarded-For shapes without falling back to a spoofable entry', async () => {
    const t = await startStubbedGateway({ mode: 'gateway', heartbeat: HEARTBEAT });
    try {
      // Whitespace and a trailing empty entry must not shift which entry is authoritative...
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: { 'x-forwarded-for': '6.6.6.6 ,  9.9.9.9 , ' },
      });
      // ...and an empty header falls back to the socket address, never to nothing.
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, { headers: { 'x-forwarded-for': '' } });
      expect(t.limiterCalls.map(c => c.ip)).toEqual(['9.9.9.9', '127.0.0.1']);
    } finally {
      await t.gateway.close();
    }
  });

  it('ignores X-Forwarded-For entirely with no trusted proxy', async () => {
    const t = await startStubbedGateway({ mode: 'all', proxyKind: 'none', heartbeat: HEARTBEAT });
    try {
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: { 'x-forwarded-for': '6.6.6.6' },
      });
      expect(t.limiterCalls).toHaveLength(1);
      expect(t.limiterCalls[0].ip).toBe('127.0.0.1');
    } finally {
      await t.gateway.close();
    }
  });

  it('rate-limits by CloudFront-Viewer-Address when the ingress is cloudfront', async () => {
    const t = await startStubbedGateway({ mode: 'gateway', proxyKind: 'cloudfront', heartbeat: HEARTBEAT });
    try {
      // CloudFront sets this header itself and strips any client-supplied version, so the IP is authoritative even
      // when XFF (which now carries a two-hop chain: CloudFront then API Gateway) points at the CloudFront edge.
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: {
          'cloudfront-viewer-address': '203.0.113.7:52345',
          'x-forwarded-for': '203.0.113.7, 130.176.0.10',
        },
      });
      // IPv6 form: brackets and port must both come off.
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: { 'cloudfront-viewer-address': '[2001:db8::1]:65535' },
      });
      // Missing header falls back to the socket peer, never to XFF.
      await fetch(`${t.url}/${SIPA_RESOLVER}/${resolveCallData()}.json`, {
        headers: { 'x-forwarded-for': '6.6.6.6' },
      });
      expect(t.limiterCalls.map(c => c.ip)).toEqual(['203.0.113.7', '2001:db8::1', '127.0.0.1']);
    } finally {
      await t.gateway.close();
    }
  });
});

// ── Proof cache ───────────────────────────────────────────────────────────────

const OPERATOR = '0x00000000000000000000000000000000000000ee' as Address;
const L2_ADDRESS = `0x${'11'.repeat(32)}` as Hex;
const OTHER_L2_ADDRESS = `0x${'22'.repeat(32)}` as Hex;
const PORTAL = '0x00000000000000000000000000000000000000f1' as Address;
const FEE_STORE = '0x00000000000000000000000000000000000000f2' as Address;
const CACHED_RESPONSE = '0xcac4ed' as Hex;
const FRESH_RESPONSE = '0xfe5' as Hex;
const DAY = 20_000;

/** A registry the gateway can read one registration out of. `l2Address` moves the registry context. */
function fakeRegistry(l2Address: Hex): { publicClient: PublicClient; registration: NameRegistration } {
  const user = {
    nameHash: NAME_HASH,
    l2Address,
    rollupVersion: 1n,
    publicKey: { x: 1n, y: 2n },
    resolverOperator: OPERATOR,
    resolver: SIPA_RESOLVER as Address,
  };
  const resolverOperator = {
    publicKey: { x: 3n, y: 4n },
    l2Address,
    url: 'https://gateway.example',
    oxidePortal: PORTAL,
    depositFeeStore: FEE_STORE,
  };
  const publicClient = {
    readContract: ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'userByNameHash':
          return Promise.resolve(USER_ADDRESS);
        case 'getUser':
          return Promise.resolve(user);
        case 'resolverOperators':
          return Promise.resolve([
            resolverOperator.publicKey,
            resolverOperator.l2Address,
            resolverOperator.url,
            resolverOperator.oxidePortal,
            resolverOperator.depositFeeStore,
          ]);
        default:
          return Promise.reject(new Error(`unexpected readContract: ${functionName}`));
      }
    },
    getBlock: () => Promise.resolve({ timestamp: BigInt(DAY) * 86_400n }),
  } as unknown as PublicClient;
  return { publicClient, registration: { userAddress: USER_ADDRESS as Address, user, resolverOperator } };
}

/** A store that serves one cached row for one registry context, and records what it was asked for. */
function fakeCacheStore(servedContext?: Hex) {
  const pops: { userAddress: Hex; day: number; contextHash: Hex }[] = [];
  const stored: Omit<ResolutionRecord, 'sipaState'>[] = [];
  const store = {
    popCachedProof: (userAddress: Hex, day: number, hash: Hex) => {
      pops.push({ userAddress, day, contextHash: hash });
      return Promise.resolve(hash === servedContext ? CACHED_RESPONSE : undefined);
    },
    putResolution: (rec: Omit<ResolutionRecord, 'sipaState'>) => {
      stored.push(rec);
      return Promise.resolve();
    },
  } as unknown as ResolverStore;
  return { store, pops, stored };
}

describe('computeResolveResponse cache path', () => {
  const issue: IssueResolution = (_deps, _registration, day) =>
    Promise.resolve({
      record: resolutionRecord(EthAddress.fromString('0x0000000000000000000000000000000000000007'), { day }),
      response: FRESH_RESPONSE,
    });

  const deps = (publicClient: PublicClient, store: ResolverStore, proofJobQueue?: InMemoryProofJobQueue): GatewayDeps =>
    ({
      config: { accountRegistryAddress: EthAddress.fromString(REGISTRY_ADDRESS) } as ResolverConfig,
      store,
      publicClient,
      log: createLogger('test'),
      issue,
      proofJobQueue,
    }) as unknown as GatewayDeps;

  it('serves a cached row for the current registry context and posts a refill job', async () => {
    const { publicClient, registration } = fakeRegistry(L2_ADDRESS);
    const { store, pops, stored } = fakeCacheStore(contextHash(registration));
    const queue = new InMemoryProofJobQueue();

    const result = await computeResolveResponse(deps(publicClient, store, queue), NAME_HASH);

    expect(result).toEqual({ response: CACHED_RESPONSE, outcome: 'cache_hit' });
    expect(pops).toEqual([{ userAddress: USER_ADDRESS, day: DAY, contextHash: contextHash(registration) }]);
    // The pop already activated the row, so the gateway must not insert a second resolution.
    expect(stored).toEqual([]);
    expect(queue.posted).toEqual([USER_ADDRESS]);
  });

  it('proves inline when the cache is empty', async () => {
    const { publicClient } = fakeRegistry(L2_ADDRESS);
    const { store, stored } = fakeCacheStore();
    const queue = new InMemoryProofJobQueue();

    const result = await computeResolveResponse(deps(publicClient, store, queue), NAME_HASH);

    expect(result).toEqual({ response: FRESH_RESPONSE, outcome: 'cache_miss' });
    expect(stored.map(r => r.day)).toEqual([DAY]);
    // Nothing was served, so there is no emptied slot to refill.
    expect(queue.posted).toEqual([]);
  });

  it('proves inline when the registry moved under a cached row', async () => {
    // The row was made for the old context; the registry now says something else, so it must not be served.
    const { registration: old } = fakeRegistry(L2_ADDRESS);
    const { publicClient } = fakeRegistry(OTHER_L2_ADDRESS);
    const { store, pops, stored } = fakeCacheStore(contextHash(old));

    const result = await computeResolveResponse(deps(publicClient, store, new InMemoryProofJobQueue()), NAME_HASH);

    expect(result.outcome).toBe('cache_miss');
    expect(result.response).toBe(FRESH_RESPONSE);
    expect(pops[0].contextHash).not.toBe(contextHash(old));
    expect(stored).toHaveLength(1);
  });

  it('never touches the cache when no queue is configured', async () => {
    const { publicClient, registration } = fakeRegistry(L2_ADDRESS);
    const { store, pops } = fakeCacheStore(contextHash(registration));

    const result = await computeResolveResponse(deps(publicClient, store), NAME_HASH);

    expect(result).toEqual({ response: FRESH_RESPONSE, outcome: 'success' });
    expect(pops).toEqual([]);
  });
});
