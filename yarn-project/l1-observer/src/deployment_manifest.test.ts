import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import {
  distinctAddresses,
  manifestChainId,
  parseManifest,
  portalAddresses,
  readManifest,
  singleAddress,
} from './deployment_manifest.js';

const URL = 'https://manifests.example/dev.v4.json';
const ZERO = '0x0000000000000000000000000000000000000000';
const L2_TOKEN = '0x1111111111111111111111111111111111111111111111111111111111111111';
const PORTAL_A = '0x00000000000000000000000000000000000000AA';
const PORTAL_B = '0x00000000000000000000000000000000000000bb';
const TOKEN = '0x0000000000000000000000000000000000000001' as Address;
const REGISTRY_A = '0x0000000000000000000000000000000000000002' as Address;
const REGISTRY_B = '0x0000000000000000000000000000000000000003' as Address;
const SIPA_FACTORY_A = '0x0000000000000000000000000000000000000004' as Address;
const SIPA_FACTORY_B = '0x0000000000000000000000000000000000000014' as Address;
const ACCOUNT_FACTORY_A = '0x0000000000000000000000000000000000000005' as Address;
const ACCOUNT_FACTORY_B = '0x0000000000000000000000000000000000000015' as Address;
const OTHER = '0x0000000000000000000000000000000000000021' as Address;

describe('readManifest', () => {
  it('parses a v4 document with a fetch it is given', async () => {
    const fetchFn = fakeFetch({ ok: true, body: document([entry({ portal: PORTAL_A })]) });

    const manifest = await readManifest(URL, fetchFn as unknown as typeof fetch);

    expect(manifest.schemaVersion).toBe('4');
    expect(manifest.deployments).toHaveLength(1);
    expect(fetchFn.urls).toEqual([URL]);
  });

  it('rejects an HTTP error', async () => {
    const fetchFn = fakeFetch({ ok: false, status: 503, body: {} });

    await expect(readManifest(URL, fetchFn as unknown as typeof fetch)).rejects.toThrow(
      `deployment env manifest fetch ${URL} returned HTTP 503`,
    );
  });
});

describe('parseManifest', () => {
  it('checksums addresses and keeps every entry', () => {
    const manifest = parseManifest(
      URL,
      document([entry({ portal: PORTAL_A.toLowerCase() }), entry({ portal: PORTAL_B, label: 'v2' })]),
    );

    expect(manifest.deployments.map(deployment => deployment.portal)).toEqual([PORTAL_A, PORTAL_B]);
    expect(manifest.deployments[0]).toMatchObject({ label: 'v1', chainId: '11155111', token: TOKEN });
  });

  it.each([
    ['a v3 document', { schemaVersion: '3', shared: {}, versions: {} }, `${URL} has unsupported schemaVersion "3"`],
    ['a non-object document', 'text', `${URL} has unsupported schemaVersion undefined`],
    ['a missing deployments array', { schemaVersion: '4', deployments: {} }, `${URL} has no deployments array`],
    ['an empty deployments array', { schemaVersion: '4', deployments: [] }, `${URL} lists no deployments`],
    ['a non-object entry', document(['entry']), `${URL} deployments[0].portal is missing: undefined`],
    ['a missing field', document([entry({ label: undefined })]), `${URL} deployments[0].label is missing: undefined`],
    ['an empty field', document([entry({ chainId: '' })]), `${URL} deployments[0].chainId is missing: ""`],
    [
      'a malformed address',
      document([entry({ token: '0x12' })]),
      `${URL} deployments[0].token is not an address: "0x12"`,
    ],
    [
      'a zero contract address',
      document([entry({ sipaFactory: ZERO })]),
      `${URL} deployments[0].sipaFactory is the zero address`,
    ],
    [
      'a non-numeric chain ID',
      document([entry({ chainId: 'sepolia' })]),
      'invalid deployment env manifest chainId: sepolia',
    ],
  ])('rejects %s', (_name, value, message) => {
    expect(() => parseManifest(URL, value)).toThrow(message);
  });

  it.each([
    ['chainId', '11155111', '1'],
    ['token', TOKEN, OTHER],
  ])('rejects entries that disagree on %s', (field, first, second) => {
    const value = document([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B, label: 'v2', [field]: second })]);

    expect(() => parseManifest(URL, value)).toThrow(
      `deployment env manifest entries disagree on ${field}: ${PORTAL_A} has ${first}, ${PORTAL_B} has ${second}`,
    );
  });

  it('accepts entries from two registry generations', () => {
    const manifest = parseManifest(
      URL,
      document([
        entry({ portal: PORTAL_A }),
        entry({
          portal: PORTAL_B,
          label: 'v2',
          nameRegistry: REGISTRY_B,
          sipaFactory: SIPA_FACTORY_B,
          accountFactory: ACCOUNT_FACTORY_B,
        }),
      ]),
    );

    expect(distinctAddresses(manifest, 'nameRegistry')).toEqual([REGISTRY_A, REGISTRY_B]);
    expect(distinctAddresses(manifest, 'sipaFactory')).toEqual([SIPA_FACTORY_A, SIPA_FACTORY_B]);
    expect(distinctAddresses(manifest, 'accountFactory')).toEqual([ACCOUNT_FACTORY_A, ACCOUNT_FACTORY_B]);
  });

  it('rejects two entries with the same portal in different case', () => {
    const value = document([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v2' }),
      entry({ portal: PORTAL_A.toLowerCase(), label: 'v3' }),
    ]);

    expect(() => parseManifest(URL, value)).toThrow(
      `deployment env manifest ${URL} lists portal ${PORTAL_A} twice: deployments[0] (v1) and deployments[2] (v3)`,
    );
  });

  it('rejects two entries with the same label', () => {
    const value = document([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B })]);

    expect(() => parseManifest(URL, value)).toThrow(
      `deployment env manifest ${URL} lists label v1 twice: deployments[0] (${PORTAL_A}) and deployments[1] (${PORTAL_B})`,
    );
  });

  it('accepts the zero address for a subsidy contract or FPC funder', () => {
    const manifest = parseManifest(
      URL,
      document([entry({ depositSubsidy: ZERO, withdrawalSubsidy: ZERO, proverSubsidy: ZERO, fpcFunder: ZERO })]),
    );

    expect(distinctAddresses(manifest, 'depositSubsidy')).toEqual([]);
    expect(distinctAddresses(manifest, 'withdrawalSubsidy')).toEqual([]);
    expect(distinctAddresses(manifest, 'proverSubsidy')).toEqual([]);
    expect(distinctAddresses(manifest, 'fpcFunder')).toEqual([]);
  });
});

describe('manifest handles', () => {
  const manifest = parseManifest(
    URL,
    document([
      entry({ portal: PORTAL_A, nameRegistry: REGISTRY_A }),
      entry({ portal: PORTAL_B, label: 'v2', nameRegistry: REGISTRY_B }),
    ]),
  );

  it('lists the portal of every entry', () => {
    expect(portalAddresses(manifest)).toEqual([PORTAL_A, PORTAL_B]);
  });

  it('lists the distinct values of a handle', () => {
    expect(distinctAddresses(manifest, 'nameRegistry')).toEqual([REGISTRY_A, REGISTRY_B]);
    expect(distinctAddresses(manifest, 'token')).toEqual([TOKEN]);
  });

  it('returns the one value of a handle every entry shares', () => {
    expect(singleAddress(manifest, 'token')).toBe(TOKEN);
    expect(manifestChainId(manifest)).toBe(11155111);
  });

  it('rejects a handle the entries disagree on', () => {
    expect(() => singleAddress(manifest, 'nameRegistry')).toThrow(
      `disagree on nameRegistry: ${PORTAL_A} has ${REGISTRY_A}, ${PORTAL_B} has ${REGISTRY_B}`,
    );
  });
});

function fakeFetch(response: { ok: boolean; status?: number; body: unknown }) {
  const urls: string[] = [];
  const fetchFn = (url: string) => {
    urls.push(url);
    return Promise.resolve({
      ok: response.ok,
      status: response.status ?? 200,
      json: () => Promise.resolve(response.body),
    });
  };
  return Object.assign(fetchFn, { urls });
}

function document(deployments: unknown[]): unknown {
  return { schemaVersion: '4', deployments };
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    portal: PORTAL_A,
    label: 'v1',
    chainId: '11155111',
    token: TOKEN,
    sipaFactory: SIPA_FACTORY_A,
    accountFactory: ACCOUNT_FACTORY_A,
    nameRegistry: REGISTRY_A,
    depositSubsidy: '0x0000000000000000000000000000000000000006',
    withdrawalSubsidy: '0x0000000000000000000000000000000000000007',
    proverSubsidy: '0x000000000000000000000000000000000000000b',
    fpcFunder: '0x0000000000000000000000000000000000000008',
    l2Token: L2_TOKEN,
    rollupVersion: '3',
    ...overrides,
  };
}
