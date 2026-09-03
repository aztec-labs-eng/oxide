import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { RELAYER_PROTOCOL, RESOLVER_PROTOCOL } from '@oxide/oxide-lib/manifest_protocols.js';

import { describe, expect, it } from '@jest/globals';

import { resolveDeploymentEnvManifest } from './deployment_env_manifest.js';

const PORTAL = '0x0000000000000000000000000000000000000001';
const OTHER_PORTAL = '0x0000000000000000000000000000000000000010';
const L2_TOKEN = '0x' + '11'.repeat(32);
const NAME_REGISTRY = '0x0000000000000000000000000000000000000003';
const METADATA_REGISTRY = '0x0000000000000000000000000000000000000009';
const SIPA_FACTORY = '0x0000000000000000000000000000000000000008';
const SIPA_BROADCASTER = '0x' + '22'.repeat(32);
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000004';
const ENCLAVE_URL = 'https://enclave.example/rpc';
const DEPOSIT_SUBSIDY_MANAGER = '0x0000000000000000000000000000000000000006';
const WITHDRAWAL_SUBSIDY_MANAGER = '0x0000000000000000000000000000000000000005';
const FPC_FUNDER = '0x0000000000000000000000000000000000000007';

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: '1',
    label: 'v4',
    portal: PORTAL,
    l2Token: L2_TOKEN,
    rollupVersion: '4',
    enclaveUrl: ENCLAVE_URL,
    nameRegistry: NAME_REGISTRY,
    accountMetadataRegistry: METADATA_REGISTRY,
    sipaFactory: SIPA_FACTORY,
    l2SipaBroadcaster: SIPA_BROADCASTER,
    depositSubsidyManager: DEPOSIT_SUBSIDY_MANAGER,
    withdrawalSubsidyManager: WITHDRAWAL_SUBSIDY_MANAGER,
    operationExecutor: OPERATION_EXECUTOR,
    fpcFunder: FPC_FUNDER,
    protocols: { relayer: RELAYER_PROTOCOL, resolver: RESOLVER_PROTOCOL },
    ...overrides,
  };
}

function document(...deployments: Record<string, unknown>[]): string {
  return JSON.stringify({ schemaVersion: '4', deployments });
}

function resolve(body: string, portal = PORTAL) {
  const fetchImpl = () => Promise.resolve(new Response(body, { status: 200 }));
  return resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: 'https://manifest.example/prod.v4.json',
    portal: EthAddress.fromString(portal),
    fetch: fetchImpl as typeof fetch,
  });
}

describe('resolveDeploymentEnvManifest', () => {
  it('pins the entry by portal (any case) and reads every field from the entry itself', async () => {
    const { current, historical, skipped } = await resolve(document(entry()), PORTAL.toUpperCase().replace('0X', '0x'));
    const { publicConfig } = current;

    expect(current.label).toBe('v4');
    expect(historical).toEqual([]);
    expect(skipped).toEqual([]);
    expect(publicConfig.portal).toBeInstanceOf(EthAddress);
    expect(publicConfig.portal.toString()).toBe(PORTAL);
    expect(publicConfig.l2Token).toBeInstanceOf(AztecAddress);
    expect(publicConfig.rollupVersion).toBe(4n);
    expect(publicConfig.enclaveUrl).toBe(ENCLAVE_URL);
    expect(publicConfig.registry.toString()).toBe(NAME_REGISTRY);
    expect(publicConfig.accountMetadataRegistry.toString()).toBe(METADATA_REGISTRY);
    expect(publicConfig.sipaFactory.toString()).toBe(SIPA_FACTORY);
    expect(publicConfig.sipaBroadcaster.toString()).toBe(SIPA_BROADCASTER);
    expect(publicConfig.depositSubsidyManager.toString()).toBe(DEPOSIT_SUBSIDY_MANAGER);
    expect(publicConfig.withdrawalSubsidyManager.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
    expect(publicConfig.operationExecutor.toString()).toBe(OPERATION_EXECUTOR);
    expect(publicConfig.fpcFunder.toString()).toBe(FPC_FUNDER);
  });

  it('defaults absent subsidy managers to the zero address', async () => {
    const { depositSubsidyManager: _a, withdrawalSubsidyManager: _b, ...bare } = entry();
    const { current } = await resolve(document(bare));
    expect(current.publicConfig.depositSubsidyManager.isZero()).toBe(true);
    expect(current.publicConfig.withdrawalSubsidyManager.isZero()).toBe(true);
  });

  it('throws when the pinned portal is absent, listing the available deployments', async () => {
    await expect(resolve(document(entry()), OTHER_PORTAL)).rejects.toThrow(
      new RegExp(`no deployment with portal ${OTHER_PORTAL} \\(available: v4:${PORTAL}\\)`),
    );
  });

  it('throws on a v3 document at the v4 URL', async () => {
    const v3 = JSON.stringify({ schemaVersion: '3', shared: {}, versions: {} });
    await expect(resolve(v3)).rejects.toThrow(/unsupported schemaVersion "3" \(want "4"/);
  });

  it('watches the other same-rollup entries and excludes other rollups silently', async () => {
    const v5 = entry({ label: 'v5', portal: OTHER_PORTAL });
    const v6 = entry({ label: 'v6', portal: '0x0000000000000000000000000000000000000011', rollupVersion: '5' });
    const manifest = await resolve(document(v6, entry(), v5));
    expect(manifest.historical.map(d => [d.label, d.publicConfig.portal.toString()])).toEqual([['v5', OTHER_PORTAL]]);
    expect(manifest.skipped).toEqual([]);
  });

  it('skips another entry with an incompatible, malformed or absent protocols.relayer, and logs why', async () => {
    const major2 = entry({ label: 'v7', portal: OTHER_PORTAL, protocols: { relayer: '2.0.0', resolver: '1.0.0' } });
    const garbage = entry({
      label: 'v8',
      portal: '0x0000000000000000000000000000000000000012',
      protocols: { relayer: 'garbage', resolver: '1.0.0' },
    });
    const { protocols: _dropped, ...none } = entry({
      label: 'v9',
      portal: '0x0000000000000000000000000000000000000013',
    });
    const manifest = await resolve(document(entry(), major2, garbage, none));
    expect(manifest.historical).toEqual([]);
    expect(manifest.skipped).toEqual([
      {
        portal: OTHER_PORTAL,
        label: 'v7',
        reason: `protocols.relayer 2.0.0 incompatible with this relayer (${RELAYER_PROTOCOL})`,
      },
      {
        portal: '0x0000000000000000000000000000000000000012',
        label: 'v8',
        reason: expect.stringMatching(/not a semver/),
      },
      { portal: '0x0000000000000000000000000000000000000013', label: 'v9', reason: 'no protocols.relayer' },
    ]);
  });

  it('is fatal when the pinned entry fails the gate', async () => {
    await expect(resolve(document(entry({ protocols: { relayer: '2.0.0', resolver: '1.0.0' } })))).rejects.toThrow(
      /pinned deployment .* \(v4\): protocols.relayer 2.0.0 incompatible/,
    );
    await expect(resolve(document(entry({ schemaVersion: '2' })))).rejects.toThrow(/entry schemaVersion "2" unknown/);
    await expect(resolve(document(entry({ protocols: { relayer: 'garbage', resolver: '1.0.0' } })))).rejects.toThrow(
      /pinned deployment .*: protocols.relayer "garbage": "garbage" is not a semver/,
    );
    await expect(resolve(document(entry({ rollupVersion: '' })))).rejects.toThrow(
      /pinned deployment .*: rollupVersion "" is not a decimal integer/,
    );
  });

  it('skips another entry with an unknown schemaVersion, a malformed field or a missing field', async () => {
    const unknown = entry({ label: 'v7', portal: OTHER_PORTAL, schemaVersion: '2' });
    const badRollup = entry({ label: 'v8', portal: '0x0000000000000000000000000000000000000012', rollupVersion: 'x' });
    const { nameRegistry: _dropped, ...noRegistry } = entry({
      label: 'v9',
      portal: '0x0000000000000000000000000000000000000013',
    });
    const manifest = await resolve(document(entry(), unknown, badRollup, noRegistry));
    expect(manifest.skipped.map(s => [s.label, s.reason])).toEqual([
      ['v7', 'entry schemaVersion "2" unknown (want "1")'],
      ['v8', 'rollupVersion "x" is not a decimal integer'],
      ['v9', 'nameRegistry missing'],
    ]);
  });
});
