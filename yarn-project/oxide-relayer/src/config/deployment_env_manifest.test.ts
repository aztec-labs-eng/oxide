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

const resolve = (deployments: unknown[]) =>
  resolveDeploymentEnvManifest({ deploymentEnvManifestUrl: MANIFEST_URL, current, fetch: serve(deployments) });

const selectionFields = ['label', 'portal', 'rollupVersion', 'withdrawalProtocol'];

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

  it('rejects an unsupported schema before selecting deployments', async () => {
    await expect(
      resolveDeploymentEnvManifest({
        deploymentEnvManifestUrl: MANIFEST_URL,
        current,
        fetch: () => Promise.resolve(new Response(JSON.stringify({ schemaVersion: '3', deployments: [] }))),
      }),
    ).rejects.toThrow(/unsupported schemaVersion "3" \(want "4"/);
  });

  it('rejects duplicate portals regardless of case, naming both entries', async () => {
    const portal = address('8');
    const upper = portal.toUpperCase().replace('0X', '0x');
    await expect(resolve([entry('v11', portal), entry('v12', upper)])).rejects.toThrow(
      `has two deployments with portal ${portal}: v11:${portal} and v12:${upper}`,
    );
  });

  it('rejects duplicate labels, naming both entries', async () => {
    await expect(resolve([entry('v11', address('8')), entry('v11', address('9'))])).rejects.toThrow(
      `has two deployments with label v11: v11:${address('8')} and v11:${address('9')}`,
    );
  });

  it.each([false, true])('selects by rollup and portal regardless of label or order (reversed=%s)', async reverse => {
    const entries = [
      entry('z-receipt', address('1')),
      entry('unrelated-label', address('8')),
      entry('a-new', address('9'), { rollupVersion: '99' }),
    ];
    const result = await resolve(reverse ? entries.reverse() : entries);
    expect(result.historical.map(deployment => deployment.publicConfig.portal.toString())).toEqual([address('8')]);
  });

  it.each([undefined, 'legacy', 'unknown'])(
    'ignores protocol %s while retaining L1-operation deployments',
    async withdrawalProtocol => {
      const result = await resolve([
        entry('old', address('8'), { withdrawalProtocol }),
        entry('compatible', address('9')),
      ]);
      expect(result.historical.map(deployment => deployment.label)).toEqual(['compatible']);
    },
  );

  it.each(Object.keys(entry('v11', address('8'))).filter(field => !selectionFields.includes(field)))(
    'reports a watched entry without %s and continues with other entries',
    async field => {
      const older: Record<string, unknown> = entry('older', address('8'));
      delete older[field];
      const result = await resolve([older, entry('other', address('9'))]);
      expect(result.historical.map(deployment => deployment.label)).toEqual(['other']);
      expect(result.unreadable).toEqual([expect.stringMatching(new RegExp(`deployment ${address('8')} \\(older\\): ${field} missing`))]);
    },
  );

  it('reports a malformed watched contract address without discarding other deployments', async () => {
    const result = await resolve([
      entry('bad', address('8'), { operationExecutor: 'garbage' }),
      entry('good', address('9')),
    ]);
    expect(result.historical.map(deployment => deployment.label)).toEqual(['good']);
    expect(result.unreadable).toEqual([expect.stringMatching(/deployment .* \(bad\): operationExecutor "garbage": /)]);
  });

  it('ignores incomplete entries on other rollups or protocols', async () => {
    const result = await resolve([
      { label: 'legacy', portal: address('8'), rollupVersion: '7', withdrawalProtocol: 'legacy' },
      { label: 'different-rollup', portal: address('9'), rollupVersion: '8', withdrawalProtocol: 'l1-operation' },
    ]);
    expect(result).toEqual({ historical: [], unreadable: [] });
  });

  it('accepts future fields on watched entries', async () => {
    const result = await resolve([entry('newer', address('8'), { futureContract: address('a') })]);
    expect(result.historical.map(deployment => deployment.label)).toEqual(['newer']);
    expect(result.unreadable).toEqual([]);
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
