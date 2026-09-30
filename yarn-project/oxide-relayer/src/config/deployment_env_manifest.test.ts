import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { resolveDeploymentEnvManifest } from './deployment_env_manifest.js';
import { DeploymentManifestRefresher } from './deployment_manifest_refresher.js';
import type { ResolvedDeployment } from './deployment_receipts.js';

const MANIFEST_URL = 'https://manifest.example/dev.v4.json';
const address = (digit: string) => '0x' + digit.repeat(40);
const aztec = (digit: string) => '0x' + digit.padStart(64, '0');

const current: ResolvedDeployment = {
  label: 'brg-dev-cust-006',
  publicConfig: {
    portal: EthAddress.fromString(address('1')),
    l2Token: AztecAddress.fromStringUnsafe(aztec('2')),
    rollupVersion: 7n,
    enclaveUrl: 'https://router.dev.example',
    broadcaster: AztecAddress.fromStringUnsafe(aztec('3')),
    withdrawalSubsidy: EthAddress.ZERO,
    proverSubsidy: EthAddress.fromString(address('4')),
    plainWithdrawalExecutor: EthAddress.fromString(address('5')),
    operationExecutor: EthAddress.fromString(address('6')),
    fpcFunder: EthAddress.fromString(address('7')),
  },
};

const entry = (label: string, portal: string, extra: Record<string, unknown> = {}) => ({
  label,
  portal,
  withdrawalProtocol: 'l1-operation',
  rollupVersion: '7',
  l2Token: aztec('a'),
  enclaveUrl: 'https://router.old.example',
  l2Broadcaster: aztec('b'),
  withdrawalSubsidy: address('0'),
  proverSubsidy: address('c'),
  plainWithdrawalExecutor: address('d'),
  operationExecutor: address('e'),
  fpcFunder: address('f'),
  ...extra,
});

const serve =
  (deployments: unknown[]): typeof fetch =>
  () =>
    Promise.resolve(new Response(JSON.stringify({ schemaVersion: '4', deployments })));

describe('resolveDeploymentEnvManifest', () => {
  it('selects other L1-operation deployments on the receipt rollup and skips the receipt deployment', async () => {
    const manifest = await resolveDeploymentEnvManifest({
      deploymentEnvManifestUrl: MANIFEST_URL,
      current,
      fetch: serve([
        entry('v12', address('1')),
        entry('v11', address('8')),
        entry('other-rollup', address('9'), { rollupVersion: '8' }),
        entry('bridge-withdrawals', address('a'), { withdrawalProtocol: 'bridge' }),
      ]),
    });

    expect(manifest.historical.map(deployment => deployment.label)).toEqual(['v11']);
    expect(manifest.historical[0].publicConfig.portal.toString()).toBe(address('8'));
    expect(manifest.unreadable).toEqual([]);
  });

  it('does not need an entry for the receipt deployment', async () => {
    const manifest = await resolveDeploymentEnvManifest({
      deploymentEnvManifestUrl: MANIFEST_URL,
      current,
      fetch: serve([entry('v11', address('8'))]),
    });

    expect(manifest.historical).toHaveLength(1);
  });

  it('reports a watched entry that lacks a field the relayer reads', async () => {
    const manifest = await resolveDeploymentEnvManifest({
      deploymentEnvManifestUrl: MANIFEST_URL,
      current,
      fetch: serve([entry('v10', address('8'), { fpcFunder: undefined })]),
    });

    expect(manifest.historical).toEqual([]);
    expect(manifest.unreadable).toEqual([expect.stringMatching(/v10.*fpcFunder missing/)]);
  });
});

describe('DeploymentManifestRefresher', () => {
  it('discovers each new deployment once and never the receipt deployment', async () => {
    let deployments = [entry('v12', address('1')), entry('v11', address('8'))];
    const discovered: string[] = [];
    const refresher = new DeploymentManifestRefresher({
      deploymentEnvManifestUrl: MANIFEST_URL,
      current,
      initial: [],
      discover: deployment => discovered.push(deployment.label),
      fetch: () => serve(deployments)(MANIFEST_URL),
    });

    await refresher.runOnce();
    deployments = [...deployments, entry('v13', address('9'))];
    await refresher.runOnce();

    expect(discovered).toEqual(['v11', 'v13']);
  });
});
