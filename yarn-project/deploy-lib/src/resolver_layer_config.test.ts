import { describe, expect, it } from '@jest/globals';

import { resolverLayerConfigFor } from './resolver_layer_config.js';

describe('resolverLayerConfigFor defaults', () => {
  it('gives each layer its own prefix inside the env', () => {
    expect(resolverLayerConfigFor('dev')).toEqual({
      input: {
        l1Prefix: '/oxide/dev/l1',
        sharedPrefix: '/oxide/dev/shared',
        secretPrefix: 'oxide/dev',
      },
      resolver: {
        paramPrefix: '/oxide/dev/resolver',
        secretPrefix: 'oxide/dev/resolver',
        keysPrefix: '/oxide/dev/resolver/keys',
      },
      relayer: {
        paramPrefix: '/oxide/dev/relayer',
        secretPrefix: 'oxide/dev/relayer',
      },
      manifest: { key: 'environments/dev/environment.json' },
      region: 'us-east-1',
    });
  });
});

describe('resolverLayerConfigFor overrides', () => {
  it('moves one prefix and leaves the rest at their defaults', () => {
    const config = resolverLayerConfigFor('dev', { resolver: { paramPrefix: '/oxide-elsewhere/dev' } });
    expect(config.resolver.paramPrefix).toBe('/oxide-elsewhere/dev');
    expect(config.resolver.secretPrefix).toBe('oxide/dev/resolver');
    expect(config.input.l1Prefix).toBe('/oxide/dev/l1');
    expect(config.relayer.paramPrefix).toBe('/oxide/dev/relayer');
  });

  it('takes an explicit manifest key and region', () => {
    const config = resolverLayerConfigFor('staging', { manifest: { key: 'staging/env.json' }, region: 'eu-west-2' });
    expect(config.manifest).toEqual({ key: 'staging/env.json' });
    expect(config.region).toBe('eu-west-2');
  });
});
