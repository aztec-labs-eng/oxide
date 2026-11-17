import { describe, expect, it } from '@jest/globals';
import { type Address, getAddress } from 'viem';

import {
  defaultToken,
  distinctAddresses,
  distinctSIPAFactories,
  manifestChainId,
  parseManifest,
  portalAddresses,
  portalToken,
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
  STABLECOIN_WITHDRAWAL_SUBSIDY,
  TOKEN,
  WITHDRAWAL_SUBSIDY,
  ZERO_ADDRESS,
  deploymentOf,
  entry,
  manifestDocument,
  releasesDocument,
} from './test_helpers.js';

const PORTAL_A = '0x00000000000000000000000000000000000000AA';
const PORTAL_B = '0x00000000000000000000000000000000000000bb';
const REGISTRY_B = '0x0000000000000000000000000000000000000003' as Address;
const SIPA_FACTORY_B = '0x0000000000000000000000000000000000000014' as Address;
const ACCOUNT_FACTORY_B = '0x0000000000000000000000000000000000000015' as Address;
const OTHER = '0x0000000000000000000000000000000000000021' as Address;
const EXECUTOR = '0x0000000000000000000000000000000000000022' as Address;
const PAYOUT_TOKEN = '0x0000000000000000000000000000000000000023' as Address;
describe('readManifest', () => {
  it('parses a schema 5 document with a fetch it is given', async () => {
    const fetchFn = fakeFetch({ ok: true, body: manifestDocument([entry({ portal: PORTAL_A })]) });

    const manifest = await readManifest(MANIFEST_URL, fetchFn as unknown as typeof fetch);

    expect(manifest.schemaVersion).toBe('5');
    expect(manifest.deployments).toHaveLength(1);
    expect(fetchFn.urls).toEqual([MANIFEST_URL]);
  });

  it('reads the current fields of a deployment that lists revisions', () => {
    const revisions = [{ updatedAt: 'first', gitSha: 'sha-1', nameRegistry: OTHER, bridges: [{ bridgeId: 'brg-1' }] }];
    const manifest = parseManifest(MANIFEST_URL, manifestDocument([entry({ portal: PORTAL_A, revisions })]));

    expect(manifest.deployments).toHaveLength(1);
    expect(manifest.deployments[0].nameRegistry).toBe(NAME_REGISTRY);
  });

  it('reads the SIPA factories of each type, and the ones that the revisions replaced', () => {
    const revisions = [
      { updatedAt: 'first', gitSha: 'sha-1', sipaFactory: OTHER },
      { updatedAt: 'second', gitSha: 'sha-2', depositSIPAFactory: SIPA_FACTORY_B },
    ];
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry({ portal: PORTAL_A, registrationSIPAFactory: EXECUTOR, revisions })]),
    );
    expect(manifest.deployments[0]).toMatchObject({
      depositSIPAFactory: SIPA_FACTORY,
      registrationSIPAFactory: EXECUTOR,
      earlierSIPAFactories: [SIPA_FACTORY_B],
    });
    expect(distinctSIPAFactories(manifest)).toEqual([SIPA_FACTORY, EXECUTOR, SIPA_FACTORY_B]);
  });

  it('keeps an app entry without the SIPA factories of each type for its portal, and reads no `sipaFactory`', () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry({ portal: PORTAL_A, depositSIPAFactory: undefined, sipaFactory: OTHER })]),
    );
    expect(manifest.deployments).toHaveLength(1);
    expect(manifest.deployments[0]).toMatchObject({ portal: getAddress(PORTAL_A), depositSIPAFactory: undefined });
    expect(distinctSIPAFactories(manifest)).toEqual([]);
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
    [
      'a schema 4 document',
      { schemaVersion: '4', deployments: [entry()] },
      `${MANIFEST_URL} has unsupported schemaVersion "4" (want "5")`,
    ],
    ['a non-object document', 'text', `${MANIFEST_URL} has unsupported schemaVersion undefined`],
    ['a missing deployments array', releasesDocument({} as unknown[]), `${MANIFEST_URL} has no deployments array`],
    ['an empty deployments array', releasesDocument([]), `${MANIFEST_URL} lists no deployments`],
    [
      'a non-object entry',
      manifestDocument(['entry']),
      `${MANIFEST_URL} deployments[0].bridges is missing or empty: undefined`,
    ],
    [
      'a deployment without bridges',
      releasesDocument([entry()]),
      `${MANIFEST_URL} deployments[0].bridges is missing or empty: undefined`,
    ],
    [
      'a deployment with an empty bridges array',
      releasesDocument([{ ...entry(), bridges: [] }]),
      `${MANIFEST_URL} deployments[0].bridges is missing or empty: []`,
    ],
    [
      'a non-object bridge',
      releasesDocument([{ ...deploymentOf(entry()), bridges: ['bridge'] }]),
      `${MANIFEST_URL} deployments[0].bridges[0].portal is missing: undefined`,
    ],
    [
      'a missing field',
      manifestDocument([entry({ label: undefined })]),
      `${MANIFEST_URL} deployments[0].bridges[0].label is missing: undefined`,
    ],
    [
      'an empty field',
      manifestDocument([entry({ chainId: '' })]),
      `${MANIFEST_URL} deployments[0].bridges[0].chainId is missing: ""`,
    ],
    [
      'a malformed address',
      manifestDocument([entry({ token: '0x12' })]),
      `${MANIFEST_URL} deployments[0].bridges[0].token is not an address: "0x12"`,
    ],
    [
      'a zero contract address',
      manifestDocument([entry({ depositSIPAFactory: ZERO_ADDRESS })]),
      `${MANIFEST_URL} deployments[0].bridges[0].depositSIPAFactory is the zero address`,
    ],
    [
      'a non-numeric chain ID',
      manifestDocument([entry({ chainId: 'sepolia' })]),
      'invalid deployment env manifest chainId: sepolia',
    ],
  ])('rejects %s', (_name, value, message) => {
    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(message);
  });

  it.each([
    ['chainId', '11155111', '1'],
    ['token', TOKEN, OTHER],
  ])('rejects entries that disagree on %s', (field, first, second) => {
    const value = manifestDocument([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v6', [field]: second }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest entries disagree on ${field}: ${PORTAL_A} has ${first}, ${PORTAL_B} has ${second}`,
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
          depositSIPAFactory: SIPA_FACTORY_B,
          accountFactory: ACCOUNT_FACTORY_B,
        }),
      ]),
    );

    expect(distinctAddresses(manifest, 'nameRegistry')).toEqual([NAME_REGISTRY, REGISTRY_B]);
    expect(distinctSIPAFactories(manifest)).toEqual([SIPA_FACTORY, SIPA_FACTORY_B]);
    expect(distinctAddresses(manifest, 'accountFactory')).toEqual([ACCOUNT_FACTORY, ACCOUNT_FACTORY_B]);
  });

  it('keeps one entry for a portal that two deployments list, in any case', () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([
        entry({ portal: PORTAL_A }),
        entry({ portal: PORTAL_B, label: 'v2' }),
        entry({ portal: PORTAL_A.toLowerCase(), label: 'v3' }),
      ]),
    );

    expect(manifest.deployments.map(deployment => [deployment.label, deployment.portal])).toEqual([
      ['v1', PORTAL_A],
      ['v2', PORTAL_B],
    ]);
  });

  it('keeps one entry for a portal that two deployments list with the same migration sources', () => {
    const migrating = (label: string) =>
      entry({
        portal: PORTAL_A,
        label,
        bridgeId: 'brg-a',
        features: {
          'fea-mig': {
            project: 'migration',
            bridges: { destination: 'brg-a' },
            contracts: { migrationExecutor: EXECUTOR, migrationExecutorSubsidy: OTHER },
            variables: { sourcePortal: REGISTRY_B, payoutToken: PAYOUT_TOKEN },
          },
        },
      });

    const manifest = parseManifest(MANIFEST_URL, manifestDocument([migrating('v1'), migrating('v2')]));

    expect(manifest.deployments.map(deployment => deployment.label)).toEqual(['v1']);
  });

  it('rejects two deployments that list one portal with other fields', () => {
    const value = manifestDocument([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_A, label: 'v2', nameRegistry: REGISTRY_B }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest ${MANIFEST_URL} lists portal ${PORTAL_A} twice with another nameRegistry: deployments[0].bridges[0] (v1) and deployments[1].bridges[0] (v2)`,
    );
  });

  it('rejects two deployments with the same label', () => {
    const value = manifestDocument([entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B })]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest ${MANIFEST_URL} lists label v1 twice: deployments[0] and deployments[1]`,
    );
  });

  it('makes one entry for each bridge of a deployment, and the entries share its label', () => {
    const subsidyB = '0x0000000000000000000000000000000000000016' as Address;
    const manifest = parseManifest(
      MANIFEST_URL,
      releasesDocument([
        deploymentOf(
          entry({ portal: PORTAL_A }),
          entry({ portal: PORTAL_B, l2Token: `0x${'22'.repeat(32)}`, depositSubsidy: subsidyB }),
        ),
        deploymentOf(entry({ portal: OTHER, label: 'v2' })),
      ]),
    );

    expect(manifest.deployments.map(deployment => [deployment.label, deployment.portal])).toEqual([
      ['v1', PORTAL_A],
      ['v1', PORTAL_B],
      ['v2', OTHER],
    ]);
    expect(manifest.deployments[1]).toMatchObject({
      chainId: '11155111',
      depositSIPAFactory: SIPA_FACTORY,
      nameRegistry: NAME_REGISTRY,
      l2Token: `0x${'22'.repeat(32)}`,
      depositSubsidy: subsidyB,
    });
    expect(manifest.deployments[0].depositSubsidy).toBe(DEPOSIT_SUBSIDY);
    expect(distinctAddresses(manifest, 'depositSubsidy')).toEqual([DEPOSIT_SUBSIDY, subsidyB]);
  });

  it('rejects two bridges of one deployment with the same portal', () => {
    const value = releasesDocument([
      deploymentOf(entry({ portal: PORTAL_A }), entry({ portal: PORTAL_A.toLowerCase() })),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      `deployment env manifest ${MANIFEST_URL} lists portal ${PORTAL_A} twice in one deployment: deployments[0].bridges[0] (v1) and deployments[0].bridges[1] (v1)`,
    );
  });

  it('gives each bridge the migration sources whose destination it is', () => {
    const deployment = deploymentOf(entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B }));
    const [bridgeA, bridgeB] = deployment.bridges as Record<string, unknown>[];
    const migration = (destination: string, subsidy: Address, sourcePortal: Address) => ({
      project: 'migration',
      bridges: { destination },
      contracts: { migrationExecutor: EXECUTOR, migrationExecutorSubsidy: subsidy },
      variables: { sourcePortal, payoutToken: PAYOUT_TOKEN },
    });
    const value = releasesDocument([
      {
        ...deployment,
        bridges: [
          { ...bridgeA, bridgeId: 'brg-a', deployedAtBlock: '42' },
          { ...bridgeB, bridgeId: 'brg-b' },
        ],
        features: {
          'fea-mig-a': migration('brg-a', OTHER, REGISTRY_B),
          'fea-sky': { project: 'sky', bridges: { dai: 'brg-a' }, contracts: {} },
        },
      },
    ]);

    const [a, b] = parseManifest(MANIFEST_URL, value).deployments;

    expect(a.migrationSources).toEqual([
      { subsidy: OTHER, portal: REGISTRY_B, executor: EXECUTOR, payoutToken: PAYOUT_TOKEN, fromBlock: '42' },
    ]);
    expect(b.migrationSources).toBeUndefined();
  });

  it('rejects a migration feature without a migration executor', () => {
    const value = manifestDocument([
      entry({
        portal: PORTAL_A,
        bridgeId: 'brg-a',
        features: {
          'fea-mig': {
            project: 'migration',
            bridges: { destination: 'brg-a' },
            contracts: { migrationExecutorSubsidy: OTHER },
            variables: { sourcePortal: REGISTRY_B, payoutToken: PAYOUT_TOKEN },
          },
        },
      }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow('features.fea-mig.contracts.migrationExecutor is missing');
  });

  it('gives each bridge the swap escrow factory of the swap feature that binds it', () => {
    const deployment = deploymentOf(entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B }));
    const [bridgeA, bridgeB] = deployment.bridges as Record<string, unknown>[];
    const value = releasesDocument([
      {
        ...deployment,
        bridges: [
          { ...bridgeA, bridgeId: 'brg-a' },
          { ...bridgeB, bridgeId: 'brg-b' },
        ],
        features: {
          'fea-swap': { project: 'swap', bridges: { dai: 'brg-a' }, contracts: { swapEscrowFactory: OTHER } },
          'fea-sky': { project: 'sky', bridges: { dai: 'brg-b' }, contracts: { skyEscrowFactory: EXECUTOR } },
        },
      },
    ]);

    const [a, b] = parseManifest(MANIFEST_URL, value).deployments;

    expect(a.swapEscrowFactoryV2).toBe(OTHER);
    expect(b.swapEscrowFactoryV2).toBeUndefined();
  });

  it('keeps the swap escrow factory that a bridge names itself', () => {
    const value = manifestDocument([entry({ portal: PORTAL_A, swapEscrowFactoryV2: EXECUTOR })]);

    expect(parseManifest(MANIFEST_URL, value).deployments[0].swapEscrowFactoryV2).toBe(EXECUTOR);
  });

  it('rejects two swap features for one bridge', () => {
    const swap = (factory: Address) => ({
      project: 'swap',
      bridges: { dai: 'brg-a' },
      contracts: { swapEscrowFactory: factory },
    });
    const value = manifestDocument([
      entry({
        portal: PORTAL_A,
        bridgeId: 'brg-a',
        features: { 'fea-swap-1': swap(OTHER), 'fea-swap-2': swap(EXECUTOR) },
      }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow('has more than one swap feature');
  });

  it('rejects a swap feature without a swap escrow factory', () => {
    const value = manifestDocument([
      entry({
        portal: PORTAL_A,
        bridgeId: 'brg-a',
        features: { 'fea-swap': { project: 'swap', bridges: { dai: 'brg-a' }, contracts: {} } },
      }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(
      'features.fea-swap.contracts.swapEscrowFactory is missing',
    );
  });

  it('gives each bridge the bridge escrow factories of the cctp and across features that bind it', () => {
    const deployment = deploymentOf(entry({ portal: PORTAL_A }), entry({ portal: PORTAL_B }));
    const [bridgeA, bridgeB] = deployment.bridges as Record<string, unknown>[];
    const value = releasesDocument([
      {
        ...deployment,
        bridges: [
          { ...bridgeA, bridgeId: 'brg-a' },
          { ...bridgeB, bridgeId: 'brg-b' },
        ],
        features: {
          'fea-cctp': { project: 'cctp', bridges: { dai: 'brg-a' }, contracts: { cctpBridgeEscrowFactory: OTHER } },
          'fea-across': {
            project: 'across',
            bridges: { dai: 'brg-a' },
            contracts: { acrossBridgeEscrowFactory: EXECUTOR },
          },
        },
      },
    ]);

    const [a, b] = parseManifest(MANIFEST_URL, value).deployments;

    expect(a.cctpBridgeEscrowFactory).toBe(OTHER);
    expect(a.acrossBridgeEscrowFactory).toBe(EXECUTOR);
    expect(b.cctpBridgeEscrowFactory).toBeUndefined();
    expect(b.acrossBridgeEscrowFactory).toBeUndefined();
  });

  it('rejects two cctp features for one bridge', () => {
    const cctp = (factory: Address) => ({
      project: 'cctp',
      bridges: { dai: 'brg-a' },
      contracts: { cctpBridgeEscrowFactory: factory },
    });
    const value = manifestDocument([
      entry({
        portal: PORTAL_A,
        bridgeId: 'brg-a',
        features: { 'fea-cctp-1': cctp(OTHER), 'fea-cctp-2': cctp(EXECUTOR) },
      }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow('has more than one cctp feature');
  });

  it('takes the label of a bridge from its deployment', () => {
    const deployment = deploymentOf(entry({ portal: PORTAL_A }));
    const value = releasesDocument([{ ...deployment, bridges: [{ ...entry({ portal: PORTAL_A }), label: 'v9' }] }]);

    expect(parseManifest(MANIFEST_URL, value).deployments.map(item => item.label)).toEqual(['v1']);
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

  it('reads the optional contracts of an entry', () => {
    const contracts = {
      stablecoinWithdrawalSubsidy: STABLECOIN_WITHDRAWAL_SUBSIDY,
      swapEscrowFactory: '0x0000000000000000000000000000000000000021',
      swapEscrowFactoryV2: '0x0000000000000000000000000000000000000022',
      cctpBridgeEscrowFactory: '0x0000000000000000000000000000000000000023',
      acrossBridgeEscrowFactory: '0x0000000000000000000000000000000000000024',
    };

    const manifest = parseManifest(
      MANIFEST_URL,
      manifestDocument([entry(contracts), entry({ portal: PORTAL_B, label: 'v2' })]),
    );

    expect(manifest.deployments[0]).toMatchObject(contracts);
    expect(manifest.deployments[1]).toMatchObject(
      Object.fromEntries(Object.keys(contracts).map(field => [field, undefined])),
    );
  });

  it('accepts a bridge-only entry without the account and name contracts', () => {
    const bridge = entry({ portal: PORTAL_B, label: 'v2' });
    delete bridge.depositSIPAFactory;
    delete bridge.accountFactory;
    delete bridge.nameRegistry;
    delete bridge.depositSubsidy;

    const manifest = parseManifest(MANIFEST_URL, manifestDocument([entry({ portal: PORTAL_A }), bridge]));

    expect(manifest.deployments[1]).toMatchObject({
      depositSIPAFactory: undefined,
      accountFactory: undefined,
      nameRegistry: undefined,
      depositSubsidy: ZERO_ADDRESS,
    });
    expect(distinctSIPAFactories(manifest)).toEqual([SIPA_FACTORY]);
    expect(distinctAddresses(manifest, 'accountFactory')).toEqual([ACCOUNT_FACTORY]);
    expect(distinctAddresses(manifest, 'nameRegistry')).toEqual([NAME_REGISTRY]);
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
    manifestDocument([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v2', nameRegistry: REGISTRY_B, withdrawalSubsidy: OTHER }),
    ]),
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

  it('takes the fee token as the default token of entries with several tokens', () => {
    const twoTokens = parseManifest(
      MANIFEST_URL,
      manifestDocument([
        entry({ portal: PORTAL_A, feeToken: TOKEN }),
        entry({ portal: PORTAL_B, label: 'v2', token: OTHER, feeToken: TOKEN }),
      ]),
    );

    expect(defaultToken(twoTokens)).toBe(TOKEN);
    expect(distinctAddresses(twoTokens, 'token')).toEqual([TOKEN, OTHER]);
  });

  it('takes the shared token as the default token without a fee token, and rejects other tokens', () => {
    expect(defaultToken(manifest)).toBe(TOKEN);
    const value = manifestDocument([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v2', token: OTHER }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(`disagree on token: ${PORTAL_A} has ${TOKEN}`);
  });

  it('rejects entries that disagree on the fee token', () => {
    const value = manifestDocument([
      entry({ portal: PORTAL_A, feeToken: TOKEN }),
      entry({ portal: PORTAL_B, label: 'v2', token: OTHER, feeToken: OTHER }),
    ]);

    expect(() => parseManifest(MANIFEST_URL, value)).toThrow(`disagree on feeToken: ${TOKEN}, ${OTHER}`);
  });

  it('rejects a handle the entries disagree on', () => {
    expect(() => singleAddress(manifest, 'withdrawalSubsidy')).toThrow(
      `disagree on withdrawalSubsidy: ${PORTAL_A} has ${WITHDRAWAL_SUBSIDY}, ${PORTAL_B} has ${OTHER}`,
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
