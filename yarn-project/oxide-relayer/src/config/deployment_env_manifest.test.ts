import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { resolveDeploymentEnvManifest } from './deployment_env_manifest.js';

const PORTAL = '0x0000000000000000000000000000000000000001';
const DEPOSIT_ROUTER = '0x0000000000000000000000000000000000000002';
const DEPOSIT_FEE = '250000000000000000';
const DEPOSIT_SWAP_HELPER = '0x0000000000000000000000000000000000000009';
const L2_TOKEN = '0x' + '11'.repeat(32);
const REGISTRY = '0x0000000000000000000000000000000000000003';
const SIPA_FACTORY = '0x0000000000000000000000000000000000000008';
const SIPA_BROADCASTER = '0x' + '22'.repeat(32);
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000004';
const PLAIN_WITHDRAWAL_EXECUTOR = '0x0000000000000000000000000000000000000008';
const ENCLAVE_URL = 'https://enclave.example/rpc';
const DEPOSIT_SUBSIDY_MANAGER = '0x0000000000000000000000000000000000000006';
const WITHDRAWAL_SUBSIDY_MANAGER = '0x0000000000000000000000000000000000000005';
const FPC_FUNDER = '0x0000000000000000000000000000000000000007';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const CURRENT = {
  version: 'v4',
  portal: PORTAL,
  depositRouter: DEPOSIT_ROUTER,
  depositFee: DEPOSIT_FEE,
  depositSwapHelper: DEPOSIT_SWAP_HELPER,
  l2Token: L2_TOKEN,
  rollupVersion: '4',
  enclaveUrl: ENCLAVE_URL,
  l2SipaBroadcaster: SIPA_BROADCASTER,
  depositSubsidyManager: DEPOSIT_SUBSIDY_MANAGER,
  withdrawalSubsidyManager: WITHDRAWAL_SUBSIDY_MANAGER,
  operationExecutor: OPERATION_EXECUTOR,
  plainWithdrawalExecutor: PLAIN_WITHDRAWAL_EXECUTOR,
  fpcFunder: FPC_FUNDER,
};

function document(): string {
  return JSON.stringify({
    schemaVersion: '3',
    shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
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
    const { selectedVersion, publicConfig } = await resolve(document());

    expect(selectedVersion).toBe('v4');
    expect(publicConfig.portal).toBeInstanceOf(EthAddress);
    expect(publicConfig.l2Token).toBeInstanceOf(AztecAddress);
    expect(publicConfig.rollupVersion).toBe(4n);
    expect(publicConfig.enclaveUrl).toBe(ENCLAVE_URL);
    expect(publicConfig.portal.toString()).toBe(PORTAL);
    expect(publicConfig.depositRouter.toString()).toBe(DEPOSIT_ROUTER);
    expect(publicConfig.depositFee).toBe(BigInt(DEPOSIT_FEE));
    expect(publicConfig.depositSwapHelper.toString()).toBe(DEPOSIT_SWAP_HELPER);
    expect(publicConfig.registry.toString()).toBe(REGISTRY); // sourced from the shared block
    expect(publicConfig.sipaFactory.toString()).toBe(SIPA_FACTORY); // sourced from the shared block
    expect(publicConfig.sipaBroadcaster.toString()).toBe(SIPA_BROADCASTER); // document field `l2SipaBroadcaster`
    expect(publicConfig.depositSubsidyManager.toString()).toBe(DEPOSIT_SUBSIDY_MANAGER);
    expect(publicConfig.withdrawalSubsidyManager.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
    expect(publicConfig.operationExecutor.toString()).toBe(OPERATION_EXECUTOR);
    expect(publicConfig.plainWithdrawalExecutor.toString()).toBe(PLAIN_WITHDRAWAL_EXECUTOR);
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
    const { publicConfig } = await resolve(body);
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
    const { publicConfig } = await resolve(body);
    expect(publicConfig.depositSubsidyManager.isZero()).toBe(true);
    expect(publicConfig.withdrawalSubsidyManager.isZero()).toBe(true);
  });

  it('defaults missing router metadata for manifests published before the fields existed', async () => {
    const { depositFee: _fee, depositSwapHelper: _helper, ...currentWithoutRouterMetadata } = CURRENT;
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY },
      versions: { v4: { current: currentWithoutRouterMetadata, history: [] } },
    });

    const { publicConfig } = await resolve(body);

    expect(publicConfig.depositFee).toBe(0n);
    expect(publicConfig.depositSwapHelper.isZero()).toBe(true);
  });

  it('throws when the requested version is absent', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: { v3: { current: CURRENT, history: [] } },
    });
    await expect(resolve(body)).rejects.toThrow(/no versions\.v4/);
  });

  it('reads only the selected version, ignoring unrelated records', async () => {
    const body = JSON.stringify({
      schemaVersion: '3',
      shared: { accountRegistry: REGISTRY, sipaFactory: SIPA_FACTORY },
      versions: {
        v3: { current: { version: 'v3' }, history: [] }, // never selected, so never read
        v4: { current: CURRENT, history: [] },
      },
    });
    await expect(resolve(body)).resolves.toBeDefined();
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
