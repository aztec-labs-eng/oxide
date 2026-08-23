import { describe, expect, it } from '@jest/globals';

import { resolverSeedPlan, seedResolver } from './seed_resolver.js';

const REGISTRY = '0x1111111111111111111111111111111111111111';

describe('resolverSeedPlan', () => {
  it('requires and validates the complete staging configuration on first seed', () => {
    expect(
      resolverSeedPlan(
        {
          env: 'staging',
          aztecNodeUrl: 'https://aztec.example',
          ensDomain: 'oxide.eth',
          ensRegistry: REGISTRY,
          force: false,
          plan: false,
        },
        {},
      ),
    ).toEqual({
      values: {
        aztecNodeUrl: 'https://aztec.example',
        ens: { domain: 'oxide.eth', registry: REGISTRY, version: 'v1' },
      },
      writeAztecNode: true,
      writeEns: true,
    });
  });

  it('requires the ENS domain and registry as one input', () => {
    expect(() =>
      resolverSeedPlan(
        {
          env: 'staging',
          aztecNodeUrl: 'https://aztec.example',
          ensDomain: 'oxide.eth',
          force: false,
          plan: false,
        },
        {},
      ),
    ).toThrow(/must be supplied together/);
  });

  it('is a no-op when the recorded values match', () => {
    expect(
      resolverSeedPlan(
        { env: 'staging', force: false, plan: false },
        {
          aztecNodeUrl: 'https://aztec.example',
          ensDomain: 'oxide.eth',
          ensRegistry: REGISTRY,
          ensVersion: 'v1',
        },
      ),
    ).toMatchObject({ writeAztecNode: false, writeEns: false });
  });

  it('refuses to change seeded state without force', () => {
    expect(() =>
      resolverSeedPlan(
        { env: 'staging', aztecNodeUrl: 'https://new.example', force: false, plan: false },
        {
          aztecNodeUrl: 'https://old.example',
          ensDomain: 'oxide.eth',
          ensRegistry: REGISTRY,
          ensVersion: 'v1',
        },
      ),
    ).toThrow(/pass --force/);
  });

  it('repairs a malformed recorded ENS registry with force', () => {
    expect(
      resolverSeedPlan(
        {
          env: 'staging',
          ensDomain: 'oxide.eth',
          ensRegistry: REGISTRY,
          force: true,
          plan: false,
        },
        {
          aztecNodeUrl: 'https://aztec.example',
          ensDomain: 'oxide.eth',
          ensRegistry: 'malformed',
          ensVersion: 'v1',
        },
      ),
    ).toMatchObject({ writeAztecNode: false, writeEns: true });
  });

  it('does not accept ENS inputs for a profile with no ENS capability', () => {
    expect(() =>
      resolverSeedPlan(
        {
          env: 'prod',
          aztecNodeUrl: 'https://aztec.example',
          ensDomain: 'oxide.eth',
          ensRegistry: REGISTRY,
          force: false,
          plan: false,
        },
        {},
      ),
    ).toThrow(/does not configure ENS/);
  });
});

describe('seedResolver', () => {
  it('plans without writing SSM', async () => {
    const writes: string[] = [];
    await seedResolver(
      [
        '--env',
        'staging',
        '--aztec-node-url',
        'https://aztec.example',
        '--ens-domain',
        'oxide.eth',
        '--ens-registry',
        REGISTRY,
        '--plan',
      ],
      {
        getAztecNodeUrl: () => Promise.resolve(undefined),
        getEnsDomain: () => Promise.resolve(undefined),
        getEnsRegistry: () => Promise.resolve(undefined),
        getEnsVersion: () => Promise.resolve(undefined),
        writeAztecNodeUrl: url => {
          writes.push(url);
          return Promise.resolve();
        },
        writeEnsConfig: (...values) => {
          writes.push(...values);
          return Promise.resolve();
        },
      },
    );
    expect(writes).toEqual([]);
  });
});
