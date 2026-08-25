import { describe, expect, it, jest } from '@jest/globals';

import { resolveEnvManifest } from './env_manifest.js';

const ENVIRONMENT_URL = 'https://manifest.example/environments/staging/environment.json';
const DEPLOYMENT_ID = 'staging-oxide-v4-20260825t040735068z';
const ACCOUNT_REGISTRY = '0x1111111111111111111111111111111111111111';
const AZTEC_REGISTRY = '0x2222222222222222222222222222222222222222';

const ENVIRONMENT = {
  schemaVersion: '4',
  current: { 'oxide-v4': DEPLOYMENT_ID },
  history: { 'oxide-v4': [] },
};

const DEPLOYMENT = {
  schemaVersion: '4',
  releaseId: 'oxide-v4',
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

function fetchDocuments(environment: unknown = ENVIRONMENT, deployment: unknown = DEPLOYMENT) {
  return jest.fn((input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = url.endsWith('/environment.json') ? environment : deployment;
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as typeof fetch;
}

describe('resolveEnvManifest', () => {
  it('resolves environment current to one immutable deployment', async () => {
    const fetchFn = fetchDocuments();
    const manifest = await resolveEnvManifest({ envManifestUrl: ENVIRONMENT_URL, version: 'v4', fetch: fetchFn });

    expect(manifest.selectedReleaseId).toBe('oxide-v4');
    expect(manifest.deploymentId).toBe(DEPLOYMENT_ID);
    expect(manifest.publicConfig.chainId).toBe(11155111n);
    expect(manifest.publicConfig.rollupVersion).toBe(42n);
    expect(manifest.publicConfig.aztecRegistry.toString()).toBe(AZTEC_REGISTRY);
    expect(manifest.publicConfig.registry.toString()).toBe(ACCOUNT_REGISTRY);
    expect(manifest.publicConfig.portal.toString()).toBe(DEPLOYMENT.l1Contracts.portal);
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      `https://manifest.example/environments/staging/deployments/${DEPLOYMENT_ID}.json`,
    );
  });

  it('accepts an already-normalized release ID', async () => {
    const manifest = await resolveEnvManifest({
      envManifestUrl: ENVIRONMENT_URL,
      version: 'oxide-v4',
      fetch: fetchDocuments(),
    });
    expect(manifest.selectedReleaseId).toBe('oxide-v4');
  });

  it('rejects a release with no current deployment', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'v3',
        fetch: fetchDocuments(),
      }),
    ).rejects.toThrow(/no current\.oxide-v3/);
  });

  it('rejects a deployment belonging to another release', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'v4',
        fetch: fetchDocuments(ENVIRONMENT, { ...DEPLOYMENT, releaseId: 'oxide-v5' }),
      }),
    ).rejects.toThrow(/expected oxide-v4/);
  });

  it('rejects the legacy schema before reading a deployment', async () => {
    await expect(
      resolveEnvManifest({
        envManifestUrl: ENVIRONMENT_URL,
        version: 'v4',
        fetch: fetchDocuments({ schemaVersion: '3', versions: {} }),
      }),
    ).rejects.toThrow(/want "4"/);
  });
});
