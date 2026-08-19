import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { resolveDeploymentEnvManifest } from './deployment_env_manifest.js';

const PORTAL = '0x0000000000000000000000000000000000000001';
const L2_TOKEN = '0x' + '11'.repeat(32);
const REGISTRY = '0x0000000000000000000000000000000000000003';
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
    shared: { accountRegistry: REGISTRY },
    versions: { v4: { current: CURRENT, history: [] } },
  });
}

function resolve(body: string) {
  const fetchImpl = () => Promise.resolve(new Response(body, { status: 200 }));
  return resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: 'https://manifest.example/prod.json',
    version: 'v4',
    fetch: fetchImpl as typeof fetch,
  });
}

describe('resolveDeploymentEnvManifest', () => {
  it('reads the fields the relayer uses for the selected version', async () => {
    const { selectedVersion, current: publicConfig, history } = await resolve(document());

    expect(selectedVersion).toBe('v4');
    expect(history).toEqual([]);
    expect(publicConfig.portal).toBeInstanceOf(EthAddress);
    expect(publicConfig.l2Token).toBeInstanceOf(AztecAddress);
    expect(publicConfig.rollupVersion).toBe(4n);
    expect(publicConfig.enclaveUrl).toBe(ENCLAVE_URL);
    expect(publicConfig.portal.toString()).toBe(PORTAL);
    expect(publicConfig.registry.toString()).toBe(REGISTRY); // sourced from the shared block
    expect(publicConfig.sipaBroadcaster.toString()).toBe(SIPA_BROADCASTER); // document field `l2SipaBroadcaster`
    expect(publicConfig.depositSubsidyManager.toString()).toBe(DEPOSIT_SUBSIDY_MANAGER);
    expect(publicConfig.withdrawalSubsidyManager.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
    expect(publicConfig.operationExecutor.toString()).toBe(OPERATION_EXECUTOR);
    expect(publicConfig.fpcFunder.toString()).toBe(FPC_FUNDER);
  });

  it('reads an unprovisioned subsidy manager as the zero address', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY },
      versions: {
        v4: {
          current: { ...CURRENT, depositSubsidyManager: ZERO_ADDRESS, withdrawalSubsidyManager: ZERO_ADDRESS },
          history: [],
        },
      },
    });
    const { current: publicConfig } = await resolve(body);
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
      shared: { accountRegistry: REGISTRY },
      versions: { v4: { current: currentWithoutSubsidy, history: [] } },
    });
    const { current: publicConfig } = await resolve(body);
    expect(publicConfig.depositSubsidyManager.isZero()).toBe(true);
    expect(publicConfig.withdrawalSubsidyManager.isZero()).toBe(true);
  });

  it('throws when the requested version is absent', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY },
      versions: { v3: { current: CURRENT, history: [] } },
    });
    await expect(resolve(body)).rejects.toThrow(/no versions\.v4/);
  });

  it('reads only the selected version, ignoring unrelated records', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY },
      versions: {
        v3: { current: { version: 'v3' }, history: [] }, // never selected, so never read
        v4: { current: CURRENT, history: [] },
      },
    });
    await expect(resolve(body)).resolves.toBeDefined();
  });

  it('reads historical deployments', async () => {
    const historical = {
      ...CURRENT,
      portal: '0x0000000000000000000000000000000000000010',
      l2Token: `0x${'00'.repeat(31)}33`,
      l2SipaBroadcaster: `0x${'00'.repeat(31)}44`,
      enclaveUrl: 'https://old-enclave.example/rpc',
    };
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY },
      versions: { v4: { current: CURRENT, history: [historical] } },
    });

    const manifest = await resolve(body);
    expect(manifest.current.portal.toString()).toBe(PORTAL);
    expect(manifest.history).toHaveLength(1);
    expect(manifest.history[0].portal.toString()).toBe(historical.portal);
  });

  it('rejects duplicate portal entries', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY },
      versions: {
        v4: { current: CURRENT, history: [CURRENT] },
      },
    });
    await expect(resolve(body)).rejects.toThrow(/duplicate portal/);
  });

  it('rejects an unsupported schemaVersion', async () => {
    const body = JSON.stringify({
      schemaVersion: '1',
      shared: { accountRegistry: REGISTRY },
      versions: { v4: { current: CURRENT, history: [] } },
    });
    await expect(resolve(body)).rejects.toThrow(/schemaVersion/);
  });
});
