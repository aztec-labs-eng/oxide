import type { HttpInstanceSummary, ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { describe, expect, it } from '@jest/globals';

import { ATTR_DRAINING, ATTR_TEE_ADDRESS, TargetRegistry } from './target_registry.js';

const ADDRESS = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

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

function registryOver(
  replies: (HttpInstanceSummary[] | Error | Promise<HttpInstanceSummary[]>)[],
  ttlMs = 0,
): { registry: TargetRegistry; fake: FakeCloudMap } {
  const fake = new FakeCloudMap(replies);
  return { registry: new TargetRegistry(fake as unknown as ServiceDiscoveryClient, 'ns', 'svc', ttlMs), fake };
}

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

    expect(await registry.all()).toEqual([
      { teeAddress: ADDRESS, ip: '10.0.0.1', port: 8080, healthy: true, draining: false },
    ]);
  });

  it('keeps a draining enclave resolvable by identity but out of the selection pool', async () => {
    const { registry } = registryOver([[instance(ADDRESS, { draining: true }), instance(OTHER)]]);

    expect((await registry.routable()).map(t => t.teeAddress)).toEqual([OTHER]);
    expect(await registry.resolve(ADDRESS)).toMatchObject({ teeAddress: ADDRESS, draining: true });
  });

  it('keeps an unhealthy enclave out of the selection pool', async () => {
    const { registry } = registryOver([[instance(ADDRESS, { healthy: false })]]);

    expect(await registry.routable()).toEqual([]);
    expect(await registry.resolve(ADDRESS)).toMatchObject({ healthy: false });
  });

  it('resolves an identity regardless of the case it is asked for in', async () => {
    const { registry } = registryOver([[instance(ADDRESS)]]);

    expect(await registry.resolve(ADDRESS.toUpperCase())).toMatchObject({ teeAddress: ADDRESS });
  });

  it('serves from cache within the TTL', async () => {
    const { registry, fake } = registryOver([[instance(ADDRESS)]], 60_000);

    await registry.all();
    await registry.all();
    expect(fake.calls).toBe(1);
  });

  it('costs one DiscoverInstances call for a burst of concurrent lookups', async () => {
    let release: (instances: HttpInstanceSummary[]) => void = () => {};
    const inFlight = new Promise<HttpInstanceSummary[]>(resolve => (release = resolve));
    const { registry, fake } = registryOver([inFlight]);

    const lookups = Promise.all([registry.all(), registry.all(), registry.routable(), registry.all()]);
    release([instance(ADDRESS)]);
    for (const targets of await lookups) {
      expect(targets).toHaveLength(1);
    }
    expect(fake.calls).toBe(1);
  });

  it('re-reads once when an identity is missing, so a just-registered enclave is routable', async () => {
    const { registry, fake } = registryOver([[], [instance(ADDRESS)]]);

    expect(await registry.resolve(ADDRESS)).toMatchObject({ teeAddress: ADDRESS });
    expect(fake.calls).toBe(2);
  });

  it('gives up after one re-read so an unknown identity is not an unbounded lookup', async () => {
    const { registry, fake } = registryOver([[]]);

    expect(await registry.resolve(ADDRESS)).toBeUndefined();
    expect(fake.calls).toBe(2);
  });

  it('leaves the previous fleet view intact when a refresh fails', async () => {
    const { registry } = registryOver([[instance(ADDRESS)], new Error('DiscoverInstances throttled')]);

    await registry.all();
    await expect(registry.all()).rejects.toThrow(/throttled/);
    expect(registry.lastRoutableCount()).toBe(1);
  });

  it('recovers on the next lookup after a failed refresh', async () => {
    const { registry } = registryOver([[instance(ADDRESS)], new Error('throttled'), [instance(OTHER)]]);

    await registry.all();
    await expect(registry.all()).rejects.toThrow();
    expect((await registry.all()).map(t => t.teeAddress)).toEqual([OTHER]);
  });
});
