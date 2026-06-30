import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { parsePublicConfig, parseRegistry, resolveEnvRegistry } from './env_registry.js';

const PUBLIC_CONFIG = {
  version: 'v4',
  gitSha: 'a'.repeat(40),
  timestamp: '2026-06-16T00:00:00.000Z',
  portal: '0x0000000000000000000000000000000000000001',
  l2Token: '0x' + '11'.repeat(32),
  rollupVersion: '4',
  enclaveUrl: 'https://enclave.example/rpc',
  registry: '0x0000000000000000000000000000000000000003',
  l2SipaBroadcaster: '0x' + '22'.repeat(32),
};

describe('parseRegistry', () => {
  it('validates and normalizes a selected public config shape', () => {
    const registry = parseRegistry({
      schemaVersion: '2',
      versions: { v4: { current: PUBLIC_CONFIG, history: [] } },
    });
    const publicConfig = parsePublicConfig(registry.versions.v4!.current, { parentVersion: 'v4' });

    expect(publicConfig.portal).toBeInstanceOf(EthAddress);
    expect(publicConfig.l2Token).toBeInstanceOf(AztecAddress);
    expect(publicConfig.rollupVersion).toBe(4n);
    expect(publicConfig.enclaveUrl).toBe('https://enclave.example/rpc');
    expect(publicConfig.portal.toString()).toBe('0x0000000000000000000000000000000000000001');
    expect(publicConfig.registry!.toString()).toBe('0x0000000000000000000000000000000000000003');
    expect(publicConfig.sipaBroadcaster!.toString()).toBe('0x' + '22'.repeat(32));
  });

  it('rejects records missing fields required by the enabled modes', () => {
    expect(() => parsePublicConfig({ ...PUBLIC_CONFIG, enclaveUrl: undefined }, { parentVersion: 'v4' })).toThrow(
      /enclaveUrl/,
    );
    expect(() => parsePublicConfig({ ...PUBLIC_CONFIG, registry: undefined }, { parentVersion: 'v4' })).toThrow(
      /registry/,
    );
  });

  it('only enforces the enabled modes\u2019 fields', () => {
    // Withdrawals-only: deposit fields may be absent, but enclaveUrl is still required.
    expect(() =>
      parsePublicConfig(
        { ...PUBLIC_CONFIG, registry: undefined, l2SipaBroadcaster: undefined },
        { modes: ['withdrawals'], parentVersion: 'v4' },
      ),
    ).not.toThrow();
    expect(() =>
      parsePublicConfig({ ...PUBLIC_CONFIG, enclaveUrl: undefined }, { modes: ['withdrawals'], parentVersion: 'v4' }),
    ).toThrow(/enclaveUrl/);

    // Deposits-only: enclaveUrl may be absent, but the SIPA fields are still required.
    expect(() =>
      parsePublicConfig({ ...PUBLIC_CONFIG, enclaveUrl: undefined }, { modes: ['deposits'], parentVersion: 'v4' }),
    ).not.toThrow();
    expect(() =>
      parsePublicConfig(
        { ...PUBLIC_CONFIG, l2SipaBroadcaster: undefined },
        { modes: ['deposits'], parentVersion: 'v4' },
      ),
    ).toThrow(/sipaBroadcaster/);
  });

  it('does not reject unrelated legacy version records before selection', () => {
    expect(() =>
      parseRegistry({
        schemaVersion: '2',
        versions: {
          v3: { current: { version: 'v3' }, history: [{ version: 'v2' }] },
          v4: { current: PUBLIC_CONFIG, history: [] },
        },
      }),
    ).not.toThrow();
  });
});

describe('resolveEnvRegistry', () => {
  it('selects the requested current version', async () => {
    const body = JSON.stringify({ schemaVersion: '2', versions: { v4: { current: PUBLIC_CONFIG, history: [] } } });
    const fetchImpl = () => Promise.resolve(new Response(body, { status: 200 }));

    const resolved = await resolveEnvRegistry({
      envRegistryUrl: 'https://registry.example/prod.json',
      version: 'v4',
      fetch: fetchImpl as typeof fetch,
    });

    expect(resolved.publicConfig.rollupVersion).toBe(4n);
  });

  it('folds the shared L1 Registry into a version record that lacks its own', async () => {
    const withoutRegistry: Record<string, unknown> = { ...PUBLIC_CONFIG };
    delete withoutRegistry.registry;
    const body = JSON.stringify({
      schemaVersion: '2',
      shared: { registry: '0x0000000000000000000000000000000000000003' },
      versions: { v4: { current: withoutRegistry, history: [] } },
    });
    const fetchImpl = () => Promise.resolve(new Response(body, { status: 200 }));

    const resolved = await resolveEnvRegistry({
      envRegistryUrl: 'https://registry.example/prod.json',
      version: 'v4',
      fetch: fetchImpl as typeof fetch,
    });

    expect(resolved.publicConfig.registry!.toString()).toBe('0x0000000000000000000000000000000000000003');
  });
});
