import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type LegacySource, backfillReleases, legacyRelease } from '../composer/backfill_legacy_release.js';
import { type Entry, entryUnit } from '../composer/compose_deployment.js';
import { upsertRelease } from '../composer/publish_deployment_manifest.js';
import { addBridge, dependsOn, fakeAws, hex } from './fixtures.js';

type Json = Record<string, unknown>;

const shared = {
  chainId: '11155111',
  rollupVersion: '1821665230',
  nameRegistry: hex('d', 40),
  accountFactory: hex('f', 40),
  updatedAt: '2026-10-09T15:56:18.144Z',
};
const dai = {
  ...shared,
  label: 'v12',
  deployedAt: '2026-09-24T17:42:54.533Z',
  gitSha: 'edf0c71d543a2cd989b4a4f9dbc61a06d2e4b4c9',
  portal: hex('1', 40),
  token: hex('a', 40),
  l2Token: hex('b', 64),
  enclaveUrl: 'https://v12.example/rpc',
  plainWithdrawalExecutor: hex('2', 40),
  registrationController: hex('3', 40),
};
const sky = {
  ...shared,
  label: 'v12-sky',
  deploymentId: 'dep-sky',
  deploymentType: 'oxide-bridge',
  warnings: ['rollup-not-canonical'],
  deployedAt: '2026-10-09T15:35:25.993Z',
  gitSha: 'a01cc7dd4bed85bb76a95f8380568afb2736e177',
  portal: hex('4', 40),
  token: hex('a', 40),
  underlying: hex('5', 40),
  l2Token: hex('c', 64),
  enclaveUrl: 'https://flt-sky.example/rpc',
  plainWithdrawalExecutor: hex('6', 40),
};
const source = (deployments: Json[], schemaVersion = '4'): LegacySource => ({
  url: 'https://earlier.example/staging.v4.json',
  sha256: '0'.repeat(64),
  document: { schemaVersion, deployments },
});
const build = (deployments: Json[] = [dai, sky], labels = ['v12', 'v12-sky']) =>
  legacyRelease(source(deployments), labels, 'dep-legacy', 11155111);

// What a client that reads each bridge as the deployment fields with the bridge fields over them sees.
function flatten(release: Json): Json[] {
  const { bridges, ...deployment } = release as Json & { bridges: Json[] };
  return bridges.map(bridge => ({ ...deployment, ...bridge }));
}

test('a backfill lists the earlier entries as one app deployment whose bridges give each entry back', () => {
  const release = build() as unknown as Json;
  assert.equal(release.deploymentId, 'dep-legacy');
  assert.equal(release.deploymentType, 'oxide-app');
  assert.equal(release.label, 'dep-legacy');
  assert.deepEqual(release.legacySource, { url: 'https://earlier.example/staging.v4.json', sha256: '0'.repeat(64) });
  // Shared values go on the deployment once; the others go on each bridge.
  assert.equal(release.nameRegistry, shared.nameRegistry);
  assert.equal(release.rollupVersion, shared.rollupVersion);
  assert.equal(release.portal, undefined);
  const [first, second] = flatten(release);
  const { label: _daiLabel, ...daiFields } = dai;
  const { label: _skyLabel, deploymentId: _id, deploymentType: _type, warnings: _warnings, ...skyFields } = sky;
  assert.deepEqual(
    { ...first, deploymentId: undefined, deploymentType: undefined, label: undefined, legacySource: undefined },
    {
      ...daiFields,
      legacyLabel: 'v12',
      deploymentId: undefined,
      deploymentType: undefined,
      label: undefined,
      legacySource: undefined,
    },
  );
  assert.equal(second!.legacyLabel, 'v12-sky');
  for (const [name, value] of Object.entries(skyFields)) assert.deepEqual(second![name], value, name);
  // A field that only one entry has stays on that entry's bridge.
  assert.equal(first!.registrationController, dai.registrationController);
  assert.equal(second!.registrationController, undefined);
});

test('a backfill takes only listed, complete entries on the environment chain', () => {
  assert.throws(() => legacyRelease(source([dai], '5'), ['v12'], 'dep-legacy', 11155111), /schema version 4/);
  assert.throws(() => build([dai], ['v12', 'v13']), /lists 0 entries with label v13/);
  assert.throws(() => build([dai, { ...dai }], ['v12']), /lists 2 entries with label v12/);
  assert.throws(() => build([dai], ['v12', 'v12']), /give each earlier label once/);
  assert.throws(() => build([{ ...dai, l2Token: '' }], ['v12']), /v12 has no l2Token/);
  assert.throws(() => build([{ ...dai, portal: 'nope' }], ['v12']), /v12 portal/);
  assert.throws(() => build([{ ...dai, chainId: '1' }], ['v12']), /on chain 1, not 11155111/);
  assert.throws(() => build([dai, { ...sky, portal: dai.portal }]), /same Portal/);
  assert.throws(() => legacyRelease(source([dai]), ['v12'], 'Not_An_ID', 11155111), /lowercase DNS label/);
});

test('backfilled history leaves the first release version for the new deployment', () => {
  const release = build();
  const releases = backfillReleases(undefined, release);
  assert.deepEqual(backfillReleases({ schemaVersion: '5', deployments: [] }, release), releases);
  assert.deepEqual(backfillReleases([], release), releases);
  assert.throws(
    () => backfillReleases({ schemaVersion: '5', deployments: [{ ...release, legacySource: undefined }] }, release),
    /is a published deployment/,
  );
  const next = { deploymentId: 'dep-v1', bridges: [{ portal: hex('9', 40) }] } as unknown as Entry;
  const published = upsertRelease(releases, next, '6');
  assert.equal(published.release.label, 'v6.0.0');
  assert.deepEqual(published.releases.deployments[0], release);
  const later = { ...next, deploymentId: 'dep-v2' } as Entry;
  assert.equal(upsertRelease(published.releases, later, '6').release.label, 'v6.0.1');
  assert.equal(upsertRelease(releases, next, '6', 'minor').release.label, 'v6.0.0');
  // A deployment with the backfill's ID would replace the earlier Portals, so the publisher refuses it.
  const reused = { deploymentId: 'dep-legacy', bridges: [{ portal: hex('8', 40) }] } as unknown as Entry;
  assert.throws(() => upsertRelease(published.releases, reused, '6'), /dep-legacy is a backfilled earlier release/);
});

test('the backfill command only writes app history and publication selects the first new app', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-backfill-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalog = fakeAws(directory);
  const file = path.join(directory, 'earlier.json');
  writeFileSync(file, JSON.stringify(source([dai, sky]).document));
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const bucket = 'oxide-releases-dev-test';
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...catalog.env, TARGET_ENVIRONMENT: 'dev' },
    });
  const args = [
    'backfill_legacy_release',
    '6',
    bucket,
    'dev',
    file,
    'v12',
    'v12-sky',
    '--deployment-id',
    'dep-v5-history',
  ];
  let result = invoke(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    catalog.keys().filter(key => key.startsWith('manifest/')),
    [],
  );
  result = invoke(...args, '--write');
  assert.equal(result.status, 0, result.stderr);
  const prefix = 'manifest/v6/dev/';
  assert.deepEqual(
    catalog.keys().filter(key => key.startsWith('manifest/')),
    [`${prefix}apps/releases.json`],
  );
  const history = catalog.read(`${prefix}apps/releases.json`).deployments as Json[];
  assert.equal(history[0]!.label, 'dep-v5-history');
  const { ref } = addBridge(catalog, 'brg-v6');
  catalog.addRecord(entryUnit, 'dep-v6', {
    stage: 'composed',
    requires: { bridge: dependsOn(catalog, 'exact', ref) },
    entry: {
      deploymentId: 'dep-v6',
      deploymentType: 'oxide-app',
      gitSha: 'a'.repeat(40),
      warnings: [],
      deployedAt: 'first',
      updatedAt: 'first',
      bridges: [{ bridgeId: 'brg-v6', portal: hex('7', 40) }],
      withdrawalProtocol: 'l1-operation',
    },
  });
  result = invoke('publish_deployment_manifest', 'dep-v6', '6', bucket, 'dev');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    catalog
      .keys()
      .filter(key => key.startsWith('manifest/'))
      .sort(),
    [
      `${prefix}apps/current.json`,
      `${prefix}apps/releases.json`,
      `${prefix}bridges/current.json`,
      `${prefix}bridges/releases.json`,
      `${prefix}releases.json`,
    ],
  );
  assert.equal(catalog.read(`${prefix}apps/current.json`).label, 'v6.0.0');
  // The publisher mirrors only the deployment it publishes; backfill_bridges_file mirrors the history.
  assert.deepEqual(
    (catalog.read(`${prefix}bridges/releases.json`).deployments as Json[]).map(item => item.label),
    ['v6.0.0'],
  );
  assert.deepEqual(
    (catalog.read(`${prefix}apps/releases.json`).deployments as Json[]).find(item => item.legacySource),
    history[0],
  );
  result = invoke(...args, '--write');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unchanged:/);
});
