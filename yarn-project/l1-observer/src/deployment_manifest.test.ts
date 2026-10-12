import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import {
  agreedToken,
  distinctAddresses,
  manifestChainId,
  parseManifest,
  portalAddresses,
  portalToken,
  readEnvironmentToken,
  readManifest,
  readPortalTokens,
  singleAddress,
} from './deployment_manifest.js';
import {
  ACCOUNT_FACTORY,
  DEPOSIT_SUBSIDY,
  L2_TOKEN,
  MANIFEST_URL,
  NAME_REGISTRY,
  SIPA_FACTORY,
  TOKEN,
  WITHDRAWAL_SUBSIDY,
  ZERO_ADDRESS,
  entry,
  manifestDocument,
} from './test_helpers.js';

const PORTAL_A = '0x00000000000000000000000000000000000000AA';
const PORTAL_B = '0x00000000000000000000000000000000000000bb';
const REGISTRY_B = '0x0000000000000000000000000000000000000003' as Address;
const SIPA_FACTORY_B = '0x0000000000000000000000000000000000000014' as Address;
const ACCOUNT_FACTORY_B = '0x0000000000000000000000000000000000000015' as Address;
const OTHER = '0x0000000000000000000000000000000000000021' as Address;
describe('readManifest', () => {
  it('parses a v4 document with a fetch it is given', async () => {
    const fetchFn = fakeFetch({ ok: true, body: manifestDocument([entry({ portal: PORTAL_A })]) });

    const manifest = await readManifest(MANIFEST_URL, fetchFn as unknown as typeof fetch);

    expect(manifest.schemaVersion).toBe('4');
    expect(manifest.deployments).toHaveLength(1);
    expect(fetchFn.urls).toEqual([MANIFEST_URL]);
  });

  it('rejects an HTTP error', async () => {
    const fetchFn = fakeFetch({ ok: false, status: 503, body: {} });

    await expect(readManifest(MANIFEST_URL, fetchFn as unknown as typeof fetch)).rejects.toThrow(
      `deployment env manifest fetch ${MANIFEST_URL} returned HTTP 503`,
    );
  });
});

describe('parseManifest', () => {
  it('checksums addresses and keeps every entry', () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry({ portal: PORTAL_A.toLowerCase() }), entry({ portal: PORTAL_B, label: 'v2' })]),
    );

    expect(manifest.deployments.map(deployment => deployment.portal)).toEqual([PORTAL_A, PORTAL_B]);
    expect(manifest.deployments[0]).toMatchObject({ label: 'v1', chainId: '11155111', token: TOKEN });
  });

  it.each([
    [
      'a v3 document',
      { schemaVersion: '3', shared: {}, versions: {} },
      `${MANIFEST_URL} has unsupported schemaVersion "3"`,
    ],
    ['a non-object document', 'text', `${MANIFEST_URL} has unsupported schemaVersion undefined`],
    [
      'a missing deployments array',
      { schemaVersion: '4', deployments: {} },
      `${MANIFEST_URL} has no deployments array`,
    ],
    ['an empty deployments array', { schemaVersion: '4', deployments: [] }, `${MANIFEST_URL} lists no deployments`],
    ['a non-object entry', manifestDocument(['entry']), `${MANIFEST_URL} deployments[0].portal is missing: undefined`],
    [
      'a missing field',
      manifestDocument([entry({ label: undefined })]),
      `${MANIFEST_URL} deployments[0].label is missing: undefined`,
    ],
    [
      'an empty field',
      manifestDocument([entry({ chainId: '' })]),
      `${MANIFEST_URL} deployments[0].chainId is missing: ""`,
    ],
    [
      'a malformed address',
      manifestDocument([entry({ token: '0x12' })]),
      `${MANIFEST_URL} deployments[0].token is not an address: "0x12"`,
    ],
    [
      'a zero contract address',
      manifestDocument([entry({ sipaFactory: ZERO_ADDRESS })]),
      `${MANIFEST_URL} deployments[0].sipaFactory is the zero address`,
    ],
    [
      'a non-numeric chain ID',
      manifestDocument([entry({ chainId: 'sepolia' })]),
      'invalid deployment env manifest chainId: sepolia',
    ],
  ])('rejects %s', (_name, value, message) => {
    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(message);
  });

  it('rejects entries that disagree on chainId', () => {
    const value = manifestDocument([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v6', chainId: '1' }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest entries disagree on chainId: ${PORTAL_A} has 11155111, ${PORTAL_B} has 1`,
    );
  });

  it('reads the environment token off the newest registration controller, else takes the one token every entry names', async () => {
    const controllerA = '0x00000000000000000000000000000000000000c1' as Address;
    const controllerB = '0x00000000000000000000000000000000000000c2' as Address;
    const client = {
      readContract: ({ address, functionName }: { address: Address; functionName: string }) => {
        expect(functionName).toBe('FEE_TOKEN');
        return Promise.resolve(address === controllerB ? OTHER.toLowerCase() : TOKEN);
      },
    } as unknown as Pick<PublicClient, 'readContract'>;
    const mixed = parseManifest(
      MANIFEST_URL,
      manifestDocument([
        entry({ portal: PORTAL_A, registrationController: controllerA }),
        entry({ portal: PORTAL_B, label: 'v6', token: OTHER, registrationController: controllerB }),
      ]),
    );
    await expect(readEnvironmentToken(client, mixed)).resolves.toBe(OTHER);
    const agreed = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B, label: 'v6' })]),
    );
    expect(agreedToken(agreed)).toBe(TOKEN);
    await expect(readEnvironmentToken(client, agreed)).resolves.toBe(TOKEN);
    const unnamed = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B, label: 'v6', token: OTHER })]),
    );
    await expect(readEnvironmentToken(client, unnamed)).rejects.toThrow(
      `deployment env manifest entries name 2 tokens (${TOKEN}, ${OTHER}) and none names a registration controller`,
    );
  });

  it('accepts entries from two registry generations', () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([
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

    expect(distinctAddresses(manifest, 'nameRegistry')).toEqual([NAME_REGISTRY, REGISTRY_B]);
    expect(distinctAddresses(manifest, 'sipaFactory')).toEqual([SIPA_FACTORY, SIPA_FACTORY_B]);
    expect(distinctAddresses(manifest, 'accountFactory')).toEqual([ACCOUNT_FACTORY, ACCOUNT_FACTORY_B]);
  });

  it('rejects two entries with the same portal in different case', () => {
    const value = manifestDocument([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v2' }),
      entry({ portal: PORTAL_A.toLowerCase(), label: 'v3' }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest ${MANIFEST_URL} lists portal ${PORTAL_A} twice: deployments[0] (v1) and deployments[2] (v3)`,
    );
  });

  it('accepts two entries with one label, one portal per token', () => {
    const value = manifestDocument([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B })]);

    expect(parseManifest(MANIFEST_URL, value).deployments.map(deployment => deployment.portal.toLowerCase())).toEqual([
      PORTAL_A.toLowerCase(),
      PORTAL_B.toLowerCase(),
    ]);
  });

  it('reads an entry published before the subsidy and broadcaster renames', () => {
    const legacy = entry({ l2SipaBroadcaster: L2_TOKEN });
    legacy.depositSubsidyManager = legacy.depositSubsidy;
    legacy.withdrawalSubsidyManager = legacy.withdrawalSubsidy;
    delete legacy.depositSubsidy;
    delete legacy.withdrawalSubsidy;
    delete legacy.proverSubsidy;

    const [deployment] = parseManifest(MANIFEST_URL, manifestDocument([legacy])).deployments;

    expect(deployment).toMatchObject({
      depositSubsidy: DEPOSIT_SUBSIDY,
      withdrawalSubsidy: WITHDRAWAL_SUBSIDY,
      proverSubsidy: ZERO_ADDRESS,
      l2Broadcaster: L2_TOKEN,
    });
  });

  it('rejects an entry with the new names and no prover subsidy', () => {
    const current = entry({});
    delete current.proverSubsidy;

    expect(() => parseManifest(MANIFEST_URL, manifestDocument([current]))).toThrow('proverSubsidy');
  });

  it('ignores a pre-launch prod label on mainnet, even when its entry is malformed', () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([
        entry({ portal: PORTAL_B, chainId: '1', label: 'v4', depositSubsidy: undefined }),
        entry({ portal: PORTAL_A, chainId: '1', label: 'v6' }),
      ]),
    );

    expect(manifest.deployments.map(deployment => deployment.label)).toEqual(['v6']);
  });

  it('on mainnet, ignores exactly the labels v1 to v5', () => {
    const labels = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v10', 'sky'];
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument(
        labels.map((label, index) =>
          entry({ portal: `0x${(0xa0 + index).toString(16).padStart(40, '0')}`, chainId: '1', label }),
        ),
      ),
    );

    expect(manifest.deployments.map(deployment => deployment.label)).toEqual(['v6', 'v10', 'sky']);
  });

  it('keeps the same label on another chain', () => {
    const manifest = parseManifest(MANIFEST_URL, manifestDocument([entry({ portal: PORTAL_A, label: 'v4' })]));

    expect(manifest.deployments.map(deployment => deployment.label)).toEqual(['v4']);
  });

  it('rejects a document that lists only pre-launch prod labels', () => {
    const value = manifestDocument([entry({ portal: PORTAL_A, chainId: '1', label: 'v2' })]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest ${MANIFEST_URL} lists only pre-launch deployments`,
    );
  });

  it('treats a missing or empty deposit subsidy as the zero address', () => {
    const missing = entry({ portal: PORTAL_A });
    delete missing.depositSubsidy;
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([
        missing,
        entry({ portal: PORTAL_B, label: 'v2', depositSubsidy: '' }),
        entry({ portal: '0x00000000000000000000000000000000000000cc', label: 'v3' }),
      ]),
    );

    expect(manifest.deployments.map(deployment => deployment.depositSubsidy)).toEqual([
      ZERO_ADDRESS,
      ZERO_ADDRESS,
      DEPOSIT_SUBSIDY,
    ]);
    expect(distinctAddresses(manifest, 'depositSubsidy')).toEqual([DEPOSIT_SUBSIDY]);
  });

  it('accepts the zero address for a subsidy contract or FPC funder', () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([
        entry({
          depositSubsidy: ZERO_ADDRESS,
          withdrawalSubsidy: ZERO_ADDRESS,
          proverSubsidy: ZERO_ADDRESS,
          fpcFunder: ZERO_ADDRESS,
        }),
      ]),
    );

    expect(distinctAddresses(manifest, 'depositSubsidy')).toEqual([]);
    expect(distinctAddresses(manifest, 'withdrawalSubsidy')).toEqual([]);
    expect(distinctAddresses(manifest, 'proverSubsidy')).toEqual([]);
    expect(distinctAddresses(manifest, 'fpcFunder')).toEqual([]);
  });
});

describe('manifest handles', () => {
  const manifest = parseManifest(
    MANIFEST_URL,
    manifestDocument([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B, label: 'v2', nameRegistry: REGISTRY_B })]),
  );

  it('lists the portal of every entry', () => {
    expect(portalAddresses(manifest)).toEqual([PORTAL_A, PORTAL_B]);
  });

  it('lists the distinct values of a handle', () => {
    expect(distinctAddresses(manifest, 'nameRegistry')).toEqual([NAME_REGISTRY, REGISTRY_B]);
    expect(distinctAddresses(manifest, 'token')).toEqual([TOKEN]);
  });

  it('returns the one value of a handle every entry shares', () => {
    expect(singleAddress(manifest, 'token')).toBe(TOKEN);
    expect(manifestChainId(manifest)).toBe(11155111);
  });

  it('rejects a handle the entries disagree on', () => {
    expect(() => singleAddress(manifest, 'nameRegistry')).toThrow(
      `disagree on nameRegistry: ${PORTAL_A} has ${NAME_REGISTRY}, ${PORTAL_B} has ${REGISTRY_B}`,
    );
  });
});

describe('readPortalTokens', () => {
  const OTHER_TOKEN = '0x0000000000000000000000000000000000000031' as Address;
  const underlyingClient = (underlyings: Record<string, Address>) => ({
    readContract: ({ address, functionName }: { address: Address; functionName: string }) => {
      expect(functionName).toBe('UNDERLYING');
      return Promise.resolve(underlyings[address.toLowerCase()]);
    },
  });

  it('reads the underlying token of every portal', async () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B, label: 'v2' })]),
    );
    const client = underlyingClient({ [PORTAL_A.toLowerCase()]: TOKEN, [PORTAL_B.toLowerCase()]: OTHER_TOKEN });

    const tokens = await readPortalTokens(client as never, manifest);

    expect(portalToken(tokens, PORTAL_A)).toBe(TOKEN);
    expect(portalToken(tokens, PORTAL_B)).toBe(OTHER_TOKEN);
  });

  it('checksums an underlying token', async () => {
    const manifest = parseManifest(MANIFEST_URL, manifestDocument([entry({ portal: PORTAL_A })]));
    const client = underlyingClient({ [PORTAL_A.toLowerCase()]: TOKEN.toLowerCase() as Address });

    const tokens = await readPortalTokens(client as never, manifest);

    expect(portalToken(tokens, PORTAL_A)).toBe(TOKEN);
  });

  it('rejects a lookup for a portal it did not read', () => {
    expect(() => portalToken(new Map(), PORTAL_A)).toThrow(`no token was read for portal ${PORTAL_A}`);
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
