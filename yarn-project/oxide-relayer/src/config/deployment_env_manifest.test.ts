import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { resolveDeploymentEnvManifest } from './deployment_env_manifest.js';

const PORTAL = '0x0000000000000000000000000000000000000001';
const L2_TOKEN = '0x' + '11'.repeat(32);
const REGISTRY = '0x0000000000000000000000000000000000000003';
const SIPA_FACTORY = '0x0000000000000000000000000000000000000008';
const SIPA_BROADCASTER = '0x' + '22'.repeat(32);
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000004';
const ENCLAVE_URL = 'https://enclave.example/rpc';
const DEPOSIT_SUBSIDY_MANAGER = '0x0000000000000000000000000000000000000006';
const WITHDRAWAL_SUBSIDY_MANAGER = '0x0000000000000000000000000000000000000005';
const FPC_FUNDER = '0x0000000000000000000000000000000000000007';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const CURRENT = {
  version: 'v4',
  portal: PORTAL,
  l2Token: L2_TOKEN,
  rollupVersion: '4',
  enclaveUrl: ENCLAVE_URL,
  l2SipaBroadcaster: SIPA_BROADCASTER,
  depositSubsidyManager: DEPOSIT_SUBSIDY_MANAGER,
  withdrawalSubsidyManager: WITHDRAWAL_SUBSIDY_MANAGER,
  operationExecutor: OPERATION_EXECUTOR,
  fpcFunder: FPC_FUNDER,
};

function document(): string {
  return JSON.stringify({
    schemaVersion: '3',
    shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
    versions: { v4: { current: CURRENT, history: [] } },
  });
}

function resolve(body: string, version = 'v4') {
  const fetchImpl = () => Promise.resolve(new Response(body, { status: 200 }));
  return resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: 'https://manifest.example/prod.json',
    version,
    fetch: fetchImpl as typeof fetch,
  });
}

describe('resolveDeploymentEnvManifest', () => {
  it('reads the fields the relayer uses for the selected version', async () => {
    const { selectedVersion, current, historical } = await resolve(document());
    const { publicConfig } = current;

    expect(selectedVersion).toBe('v4');
    expect(current.versionLabel).toBe('v4');
    expect(historical).toEqual([]);
    expect(publicConfig.portal).toBeInstanceOf(EthAddress);
    expect(publicConfig.l2Token).toBeInstanceOf(AztecAddress);
    expect(publicConfig.rollupVersion).toBe(4n);
    expect(publicConfig.enclaveUrl).toBe(ENCLAVE_URL);
    expect(publicConfig.portal.toString()).toBe(PORTAL);
    expect(publicConfig.registry.toString()).toBe(REGISTRY); // sourced from the shared block
    expect(publicConfig.sipaFactory.toString()).toBe(SIPA_FACTORY); // sourced from the shared block
    expect(publicConfig.sipaBroadcaster.toString()).toBe(SIPA_BROADCASTER); // document field `l2SipaBroadcaster`
    expect(publicConfig.depositSubsidyManager.toString()).toBe(DEPOSIT_SUBSIDY_MANAGER);
    expect(publicConfig.withdrawalSubsidyManager.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
    expect(publicConfig.operationExecutor.toString()).toBe(OPERATION_EXECUTOR);
    expect(publicConfig.fpcFunder.toString()).toBe(FPC_FUNDER);
  });

  it('reads an unprovisioned subsidy manager as the zero address', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: {
        v4: {
          current: { ...CURRENT, depositSubsidyManager: ZERO_ADDRESS, withdrawalSubsidyManager: ZERO_ADDRESS },
          history: [],
        },
      },
    });
    const { publicConfig } = (await resolve(body)).current;
    expect(publicConfig.depositSubsidyManager.isZero()).toBe(true);
    expect(publicConfig.withdrawalSubsidyManager.isZero()).toBe(true);
  });

  it('defaults a missing subsidy manager field to the zero address', async () => {
    const {
      depositSubsidyManager: _deposit,
      withdrawalSubsidyManager: _withdrawal,
      ...currentWithoutSubsidy
    } = CURRENT;
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: { v4: { current: currentWithoutSubsidy, history: [] } },
    });
    const { publicConfig } = (await resolve(body)).current;
    expect(publicConfig.depositSubsidyManager.isZero()).toBe(true);
    expect(publicConfig.withdrawalSubsidyManager.isZero()).toBe(true);
  });

  it('throws when the requested version is absent', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: { v3: { current: CURRENT, history: [] } },
    });
    await expect(resolve(body)).rejects.toThrow(/no versions\.v4/);
  });

  it('reads current and history entries across labels on the selected rollup version', async () => {
    const v5 = { ...CURRENT, version: 'v5', rollupVersion: '5' };
    const v5History = {
      ...v5,
      portal: '0x0000000000000000000000000000000000000010',
      l2Token: `0x${'00'.repeat(31)}33`,
      l2SipaBroadcaster: `0x${'00'.repeat(31)}44`,
    };
    const v5Dash1 = {
      ...v5,
      version: 'v5-1',
      portal: '0x0000000000000000000000000000000000000011',
      l2Token: `0x${'00'.repeat(31)}55`,
      l2SipaBroadcaster: `0x${'00'.repeat(31)}66`,
    };
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: {
        v4: { current: CURRENT, history: [] },
        v5: { current: v5, history: [v5History] },
        'v5-1': { current: v5Dash1, history: [] },
      },
    });
    const manifest = await resolve(body, 'v5-1');

    expect(manifest.current.publicConfig.portal.toString()).toBe(v5Dash1.portal);
    expect(manifest.historical.map(deployment => deployment.versionLabel)).toEqual(['v5', 'v5']);
    expect(manifest.historical.map(deployment => deployment.publicConfig.portal.toString())).toEqual([
      v5.portal,
      v5History.portal,
    ]);
  });

  it('attributes a history entry copied from another label to its source label', async () => {
    const v2 = {
      ...CURRENT,
      version: 'v2',
      portal: '0x0000000000000000000000000000000000000012',
      l2Token: `0x${'00'.repeat(31)}77`,
      l2SipaBroadcaster: `0x${'00'.repeat(31)}88`,
    };
    const v5 = { ...CURRENT, version: 'v5', portal: '0x0000000000000000000000000000000000000015' };
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: {
        v2: { current: v2, history: [CURRENT, v5] },
        v4: { current: CURRENT, history: [] },
        v5: { current: v5, history: [] },
      },
    });
    const manifest = await resolve(body, 'v2');

    expect(manifest.historical.map(deployment => deployment.versionLabel)).toEqual(['v4', 'v5']);
    expect(manifest.historical.map(deployment => deployment.publicConfig.portal.toString())).toEqual([
      CURRENT.portal,
      v5.portal,
    ]);
  });

  it('falls back to the enclosing label when a history entry has no version field', async () => {
    const { version: _dropped, ...unlabelled } = { ...CURRENT, portal: '0x0000000000000000000000000000000000000013' };
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: { v4: { current: CURRENT, history: [unlabelled] } },
    });
    const manifest = await resolve(body);

    expect(manifest.historical.map(deployment => deployment.versionLabel)).toEqual(['v4']);
  });

  it('skips duplicate portals on the selected rollup version', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: {
        v4: { current: CURRENT, history: [] },
        'v4-1': { current: { ...CURRENT, version: 'v4-1' }, history: [] },
      },
    });

    await expect(resolve(body)).resolves.toMatchObject({ historical: [] });
  });

  it('rejects an unsupported schemaVersion', async () => {
    const body = JSON.stringify({
      schemaVersion: '1',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: { v4: { current: CURRENT, history: [] } },
    });
    await expect(resolve(body)).rejects.toThrow(/schemaVersion/);
  });
});
