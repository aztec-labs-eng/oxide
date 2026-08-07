import type { HttpInstanceSummary, ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ATTR_DRAINING, ATTR_TEE_ADDRESS, TargetRegistry } from './target_registry.js';

const ADDRESS = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const INTERVAL_MS = 10_000;

function instance(
  teeAddress: string,
  { ip = '10.0.0.1', port = '8080', healthy = true, draining = false } = {},
): HttpInstanceSummary {
  return {
    InstanceId: teeAddress,
    HealthStatus: healthy ? 'HEALTHY' : 'UNHEALTHY',
    Attributes: {
      [ATTR_TEE_ADDRESS]: teeAddress,
      AWS_INSTANCE_IPV4: ip,
      AWS_INSTANCE_PORT: port,
      ...(draining ? { [ATTR_DRAINING]: 'true' } : {}),
    },
  };
}

/** Answers each DiscoverInstances with `replies[n]`, holding at the last entry, and counts calls. */
class FakeCloudMap {
  calls = 0;

  constructor(private readonly replies: (HttpInstanceSummary[] | Error | Promise<HttpInstanceSummary[]>)[]) {}

  send(): Promise<{ Instances: HttpInstanceSummary[] }> {
    const reply = this.replies[Math.min(this.calls++, this.replies.length - 1)];
    if (reply instanceof Error) {
      return Promise.reject(reply);
    }
    return Promise.resolve(reply).then(Instances => ({ Instances }));
  }
}

const registries: TargetRegistry[] = [];

function registryOver(replies: (HttpInstanceSummary[] | Error | Promise<HttpInstanceSummary[]>)[]): {
  registry: TargetRegistry;
  fake: FakeCloudMap;
} {
  const fake = new FakeCloudMap(replies);
  const registry = new TargetRegistry(fake as unknown as ServiceDiscoveryClient, 'ns', 'svc', INTERVAL_MS);
  registries.push(registry);
  return { registry, fake };
}

// Fake timers for every test, so the poll only advances where a test says so and no scheduled tick
// outlives the case that created it. Failure paths log by design; keep the suite output readable.
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  while (registries.length > 0) {
    registries.pop()!.stop();
  }
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('TargetRegistry', () => {
  it('drops instances that lack an identity, an address or a usable port', async () => {
    const { registry } = registryOver([
      [
        instance(ADDRESS),
        { InstanceId: 'no-attrs', HealthStatus: 'HEALTHY' },
        instance(OTHER, { ip: '' }),
        instance(OTHER, { port: 'not-a-number' }),
        instance(OTHER, { port: '0' }),
        { InstanceId: 'no-identity', HealthStatus: 'HEALTHY', Attributes: { AWS_INSTANCE_IPV4: '10.0.0.9' } },
      ],
    ]);
    await registry.start();

    expect(registry.all()).toEqual([
      { teeAddress: ADDRESS, ip: '10.0.0.1', port: 8080, healthy: true, draining: false },
    ]);
  });

  it('keeps a draining enclave resolvable by identity but out of the selection pool', async () => {
    const { registry } = registryOver([[instance(ADDRESS, { draining: true }), instance(OTHER)]]);
    await registry.start();

    expect(registry.routable().map(t => t.teeAddress)).toEqual([OTHER]);
    expect(registry.resolve(ADDRESS)).toMatchObject({ teeAddress: ADDRESS, draining: true });
  });

  it('keeps an unhealthy enclave out of the selection pool', async () => {
    const { registry } = registryOver([[instance(ADDRESS, { healthy: false })]]);
    await registry.start();

    expect(registry.routable()).toEqual([]);
    expect(registry.resolve(ADDRESS)).toMatchObject({ healthy: false });
  });

  it('resolves an identity regardless of the case it is asked for in', async () => {
    const { registry } = registryOver([[instance(ADDRESS)]]);
    await registry.start();

    expect(registry.resolve(ADDRESS.toUpperCase())).toMatchObject({ teeAddress: ADDRESS });
  });

  it('answers reads from the snapshot, so no request can trigger a DiscoverInstances call', async () => {
    const { registry, fake } = registryOver([[instance(ADDRESS)]]);
    await registry.start();

    for (let i = 0; i < 50; i++) {
      registry.all();
      registry.routable();
      registry.resolve(OTHER); // a miss costs nothing either
    }
    expect(fake.calls).toBe(1);
  });

  it('reports an identity it has not polled yet as unknown rather than re-reading', async () => {
    const { registry, fake } = registryOver([[]]);
    await registry.start();

    expect(registry.resolve(ADDRESS)).toBeUndefined();
    expect(fake.calls).toBe(1);
  });

  it('is unready until a fetch succeeds, and stays ready afterwards', async () => {
    const { registry } = registryOver([new Error('throttled'), [instance(ADDRESS)]]);
    expect(registry.ready()).toBe(false);

    await registry.start();
    expect(registry.ready()).toBe(false);

    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(registry.ready()).toBe(true);
    expect(registry.routable()).toHaveLength(1);
  });

  it('keeps the last good snapshot, and stays ready, when a later poll fails', async () => {
    const { registry, fake } = registryOver([[instance(ADDRESS)], new Error('throttled')]);
    await registry.start();

    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fake.calls).toBe(2);

    expect(registry.all().map(t => t.teeAddress)).toEqual([ADDRESS]);
    expect(registry.ready()).toBe(true);
  });

  it('does not overlap polls when a fetch outlives the interval', async () => {
    let release: (instances: HttpInstanceSummary[]) => void = () => {};
    const slow = new Promise<HttpInstanceSummary[]>(resolve => (release = resolve));
    const { registry, fake } = registryOver([slow, [instance(ADDRESS)]]);

    const started = registry.start();
    await jest.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(fake.calls).toBe(1);

    release([]);
    await started;
    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fake.calls).toBe(2);
  });
});
