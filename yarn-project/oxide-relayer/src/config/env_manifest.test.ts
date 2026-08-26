import { describe, expect, it, jest } from '@jest/globals';

import { resolveEnvManifest } from './env_manifest.js';

const ENVIRONMENT_URL = 'https://manifest.example/staging.json';
const DEPLOYMENT_ID = 'v4-20260825t040735068z';
const ACCOUNT_REGISTRY = '0x1111111111111111111111111111111111111111';
const AZTEC_REGISTRY = '0x2222222222222222222222222222222222222222';

const ENVIRONMENT = {
  schemaVersion: '5',
  environmentId: 'staging',
  tier: 'testnet',
  current: { v4: DEPLOYMENT_ID },
  history: { v4: [] },
};

const RELEASE = { schemaVersion: '5', versionId: 'v4', network: 'testnet' };

const DEPLOYMENT = {
  schemaVersion: '5',
  versionId: 'v4',
  chainId: '11155111',
  registry: AZTEC_REGISTRY,
  rollupVersion: '42',
  resolver: {
    accountRegistry: ACCOUNT_REGISTRY,
    sipaBroadcaster: `0x${'03'.repeat(32)}`,
  },
  l1Contracts: {
    portal: '0x4444444444444444444444444444444444444444',
    depositSubsidyManager: '0x5555555555555555555555555555555555555555',
    withdrawalSubsidyManager: '0x6666666666666666666666666666666666666666',
    operationExecutor: '0x7777777777777777777777777777777777777777',
    fpcFunder: '0x8888888888888888888888888888888888888888',
  },
  l2Contracts: { oxideToken: `0x${'09'.repeat(32)}` },
  tee: { rpcUrl: 'https://v4.staging.example/rpc' },
};

function fetchDocuments(
  environment: unknown = ENVIRONMENT,
  release: unknown = RELEASE,
  deployment: unknown = DEPLOYMENT,
) {
  return jest.fn((input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = url.endsWith('/staging.json') ? environment : url.includes('/releases/') ? release : deployment;
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as typeof fetch;
}

describe('resolveEnvManifest', () => {
  it('resolves environment current to one immutable deployment', async () => {
    const fetchFn = fetchDocuments();
    const manifest = await resolveEnvManifest({ envManifestUrl: ENVIRONMENT_URL, version: 'v4', fetch: fetchFn });

    expect(manifest.selectedVersionId).toBe('v4');
    expect(manifest.deploymentId).toBe(DEPLOYMENT_ID);
    expect(manifest.publicConfig.chainId).toBe(11155111n);
    expect(manifest.publicConfig.rollupVersion).toBe(42n);
    expect(manifest.publicConfig.aztecRegistry.toString()).toBe(AZTEC_REGISTRY);
    expect(manifest.publicConfig.registry.toString()).toBe(ACCOUNT_REGISTRY);
    expect(manifest.publicConfig.portal.toString()).toBe(DEPLOYMENT.l1Contracts.portal);
    expect(fetchFn).toHaveBeenNthCalledWith(2, 'https://manifest.example/releases/testnet/v4.json');
    expect(fetchFn).toHaveBeenNthCalledWith(3, `https://manifest.example/deployments/staging/${DEPLOYMENT_ID}.json`);
  });

  it('rejects an oxide-prefixed version ID', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'oxide-v4',
        fetch: fetchDocuments(),
      }),
    ).rejects.toThrow(/must be vN/);
  });

  it('rejects a release with no current deployment', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'v3',
        fetch: fetchDocuments(),
      }),
    ).rejects.toThrow(/no current\.v3/);
  });

  it('rejects a deployment belonging to another version', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'v4',
        fetch: fetchDocuments(ENVIRONMENT, RELEASE, { ...DEPLOYMENT, versionId: 'v5' }),
      }),
    ).rejects.toThrow(/expected v4/);
  });

  it('rejects the wrong release network before fetching a deployment', async () => {
    const fetchFn = fetchDocuments(ENVIRONMENT, { ...RELEASE, network: 'mainnet' });
    await expect(
      resolveEnvManifest({ envManifestUrl: ENVIRONMENT_URL, version: 'v4', fetch: fetchFn }),
    ).rejects.toThrow(/expected testnet\/v4/);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('rejects an invalid environment tier before fetching a release', async () => {
    const fetchFn = fetchDocuments({ ...ENVIRONMENT, tier: 'preview' });
    await expect(
      resolveEnvManifest({ envManifestUrl: ENVIRONMENT_URL, version: 'v4', fetch: fetchFn }),
    ).rejects.toThrow(/tier must be development, testnet, or production/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects the legacy schema before reading a deployment', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'v4',
        fetch: fetchDocuments({ schemaVersion: '3', versions: {} }),
      }),
    ).rejects.toThrow(/want "5"/);
  });
});
