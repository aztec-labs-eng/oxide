import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type DeploymentType, type Entry, entryUnit } from '../composer/compose_deployment.js';
import {
  type PublicRelease,
  publicEnvironmentPrefix,
  publicReleasePrefix,
  upsertRelease,
} from '../composer/publish_deployment_manifest.js';
import { root } from '../lib/commands.js';
import { addBridge, dependsOn, fakeAws, hex } from './fixtures.js';

type Json = Record<string, unknown>;

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const bucket = 'oxide-releases-dev-test';

const entry = (deploymentId: string, updatedAt = 'first') =>
  ({ deploymentId, bridges: [{ portal: `portal-${deploymentId}` }], updatedAt }) as unknown as Entry;
const release = (deploymentId: string, label: string, updatedAt = 'first') =>
  ({ ...entry(deploymentId, updatedAt), label, revisions: [] }) as PublicRelease;

test('first release in a major path is vX.0.0 regardless of bump', () => {
  const first = entry('dep-v8');
  const result = upsertRelease([], first, '1');
  assert.deepEqual(result, {
    releases: { schemaVersion: '5', deployments: [release('dep-v8', 'v1.0.0')] },
    release: release('dep-v8', 'v1.0.0'),
  });
  assert.equal(upsertRelease({ deployments: [] }, first, '2', 'minor').release.label, 'v2.0.0');
});

test('patch advances the highest version and minor advances its minor number', () => {
  const existing = {
    schemaVersion: '5',
    deployments: [release('dep-v8', 'v1.0.0'), release('dep-v10', 'v1.1.4'), release('dep-v11', 'v1.0.9')],
  };
  const patch = upsertRelease(existing, entry('dep-v12'), '1');
  assert.equal(patch.releases.schemaVersion, '5');
  assert.equal(patch.release.label, 'v1.1.5');
  assert.deepEqual(patch.releases.deployments.slice(0, 3), existing.deployments);
  const minor = upsertRelease(patch.releases, entry('dep-v13'), '1', 'minor');
  assert.equal(minor.release.label, 'v1.2.0');
  assert.equal(upsertRelease(minor.releases, entry('dep-v14'), '1').release.label, 'v1.2.1');
});

test('republishing a deployment ID keeps its label and replaces its entry', () => {
  const first = release('dep-v8', 'v1.1.4');
  const second = release('dep-v10', 'v1.1.5');
  const result = upsertRelease(
    { schemaVersion: '5', deployments: [first, second] },
    entry('dep-v8', 'later'),
    '1',
    'minor',
  );
  assert.deepEqual(result.release, release('dep-v8', 'v1.1.4', 'later'));
  assert.deepEqual(result.releases.deployments, [result.release, second]);
});

test('public release lists omit warnings from new and previously published entries', () => {
  const input = { ...entry('dep-v10'), warnings: ['rollup-not-canonical'] } as Entry;
  const oldCategory = { ...release('dep-v8', 'v1.0.0'), warnings: ['rollup-not-canonical'] };
  const category = upsertRelease({ schemaVersion: '5', deployments: [oldCategory] }, input, '1');
  assert.ok(category.releases.deployments.every(item => !Object.hasOwn(item, 'warnings')));
  assert.ok(!Object.hasOwn(category.release, 'warnings'));
  assert.deepEqual(input.warnings, ['rollup-not-canonical']);
});

test('legacy vX label becomes vX.0.0 when reading an existing flat array', () => {
  const result = upsertRelease([release('dep-v8', 'v1')], entry('dep-v10'), '1');
  assert.equal(result.releases.schemaVersion, '5');
  assert.deepEqual(result.releases.deployments, [release('dep-v8', 'v1.0.0'), release('dep-v10', 'v1.0.1')]);
  const wrapped = upsertRelease({ deployments: [release('dep-v8', 'v1')] }, entry('dep-v10'), '1');
  assert.equal(wrapped.releases.schemaVersion, '5');
  assert.equal(wrapped.release.label, 'v1.0.1');
});

test('older backfill labels become deployment IDs without advancing or renumbering app releases', () => {
  const history = {
    ...release('dep-v5-history', 'v6.9.9'),
    legacySource: { url: 'https://earlier.example/releases.json', sha256: 'a'.repeat(64) },
  };
  const onlyHistory = { schemaVersion: '5', deployments: [history] };
  const first = upsertRelease(onlyHistory, entry('dep-v6'), '6');
  assert.equal(first.release.label, 'v6.0.0');
  assert.deepEqual(first.releases.deployments[0], { ...history, label: 'dep-v5-history' });
  const alreadyPublished = { schemaVersion: '5', deployments: [history, release('dep-v6', 'v6.0.1')] };
  const next = upsertRelease(alreadyPublished, entry('dep-v7'), '6');
  assert.equal(next.release.label, 'v6.0.2');
  assert.equal(next.releases.deployments[1]!.label, 'v6.0.1');
  assert.equal(upsertRelease(next.releases, entry('dep-v6', 'later'), '6').release.label, 'v6.0.1');
});

test('public releases reject malformed or conflicting versions', () => {
  const first = entry('dep-v8');
  assert.throws(() => upsertRelease({}, first, '1'), /deployments must be an array/);
  assert.throws(() => upsertRelease({ schemaVersion: '3', deployments: [] }, first, '1'), /unsupported schemaVersion/);
  assert.throws(() => upsertRelease({ deployments: [release('dep-v8', 'v2.0.0')] }, first, '1'), /invalid label/);
  assert.throws(() => upsertRelease({ deployments: [release('dep-v8', 'v1.00.0')] }, first, '1'), /invalid label/);
  assert.throws(
    () => upsertRelease({ deployments: [release('dep-v8', 'v1.0.0'), release('dep-v8', 'v1.0.1')] }, first, '1'),
    /duplicate deployment/,
  );
  assert.throws(
    () => upsertRelease({ deployments: [release('dep-v8', 'v1.0.0'), release('dep-v10', 'v1.0.0')] }, first, '1'),
    /duplicate label/,
  );
  assert.throws(() => upsertRelease([], first, '01'), /major version/);
  assert.throws(() => upsertRelease([], first, '1', 'major' as 'minor'), /release bump/);
});

test('deployment type and major version select the public release path', () => {
  assert.equal(publicEnvironmentPrefix('1', 'dev'), 'manifest/v1/dev');
  assert.equal(publicReleasePrefix('2', 'dev', 'oxide-bridge'), 'manifest/v2/dev/bridges');
  assert.throws(() => publicReleasePrefix('v1', 'dev', 'oxide-bridge'), /major version/);
  assert.throws(() => publicReleasePrefix('1', 'dev', 'oxide-app' as DeploymentType), /unknown deployment type/);
});

test('republishing keeps the revisions and adds the values each update overwrote or removed', () => {
  const published = (firstProverProofSubmitter: string, updatedAt: string, gitSha: string) =>
    ({ ...entry('dep-v8', updatedAt), gitSha, firstProverProofSubmitter }) as unknown as Entry;
  // A release published before revisions existed starts with none.
  const { revisions: _none, ...stored } = { ...published('0x01', 'first', 'sha-1'), label: 'v1.0.0', revisions: [] };
  const second = upsertRelease({ schemaVersion: '5', deployments: [stored] }, published('0x02', 'second', 'sha-2'), '1');
  assert.deepEqual(second.release.revisions, [{ updatedAt: 'first', gitSha: 'sha-1', firstProverProofSubmitter: '0x01' }]);
  // An update that changes only publication fields adds no revision.
  const same = upsertRelease(second.releases, published('0x02', 'third', 'sha-3'), '1');
  assert.deepEqual(same.release.revisions, second.release.revisions);
  const fourth = upsertRelease(same.releases, published('0x04', 'fourth', 'sha-4'), '1');
  assert.deepEqual(fourth.release.revisions, [
    { updatedAt: 'first', gitSha: 'sha-1', firstProverProofSubmitter: '0x01' },
    { updatedAt: 'third', gitSha: 'sha-3', firstProverProofSubmitter: '0x02' },
  ]);
  assert.equal(fourth.release.label, 'v1.0.0');
});

// The bridges file of v6-prod when Oxide stopped publishing apps: the bridge views of the backfilled dep-legacy and
// of the app dep-v6, labelled v6.0.0. https://v6-prod.oxide.zk.money/v6/v6-prod/bridges/releases.json
const prodBridges = JSON.parse(
  readFileSync(path.join(root, 'deployer/src/test/fixtures/v6-prod-bridges-releases.json'), 'utf8'),
) as { schemaVersion: string; deployments: PublicRelease[] };

const bridgeEntry = (deploymentId: string, portal: string) =>
  ({
    deploymentId,
    deploymentType: 'oxide-bridge',
    gitSha: 'a'.repeat(40),
    deployedAt: 'first',
    updatedAt: 'first',
    bridges: [{ key: 'dai', bridgeId: 'brg-dai-v7', portal }],
  }) as unknown as Entry;

test('a bridge deployment joins a bridges file of app views, and a redeploy of an app ID is its bridge revision', () => {
  assert.deepEqual(
    prodBridges.deployments.map(item => [item.deploymentId, item.deploymentType, item.label]),
    [
      ['dep-legacy', 'oxide-app', 'dep-legacy'],
      ['dep-v6', 'oxide-app', 'v6.0.0'],
    ],
  );
  const first = upsertRelease(prodBridges, bridgeEntry('dep-v7', hex('1', 40)), '6');
  assert.equal(first.release.label, 'v6.0.1');
  assert.deepEqual(first.releases.deployments.slice(0, 2), prodBridges.deployments, 'the app views stay as history');
  assert.equal(upsertRelease(prodBridges, bridgeEntry('dep-v7', hex('1', 40)), '6', 'minor').release.label, 'v6.1.0');
  // A later bridge deployment takes the next label, and a republication keeps its own.
  const second = upsertRelease(first.releases, bridgeEntry('dep-v8', hex('2', 40)), '6');
  assert.equal(second.release.label, 'v6.0.2');
  const again = upsertRelease(second.releases, bridgeEntry('dep-v7', hex('3', 40)), '6');
  assert.equal(again.release.label, 'v6.0.1');
  assert.deepEqual(
    again.releases.deployments.map(item => [item.deploymentId, item.label]),
    [
      ['dep-legacy', 'dep-legacy'],
      ['dep-v6', 'v6.0.0'],
      ['dep-v7', 'v6.0.1'],
      ['dep-v8', 'v6.0.2'],
    ],
  );
  // A redeploy of an app deployment from before the split is its bridge revision: it keeps the ID and the label, and
  // its revisions record the app values it no longer lists, such as each bridge's gadgets.
  const gadgets = ['fpcFunder', 'stablecoinWithdrawalExecutor', 'stablecoinWithdrawalSubsidy', 'depositSubsidy'];
  const { label: _label, revisions: appRevisions, ...appView } = prodBridges.deployments[1] as unknown as Json;
  const revisioned = {
    ...appView,
    deploymentType: 'oxide-bridge',
    updatedAt: 'later',
    bridges: (appView.bridges as Json[]).map(item =>
      Object.fromEntries(Object.entries(item).filter(([name]) => !gadgets.includes(name))),
    ),
  } as unknown as Entry;
  const replaced = upsertRelease(prodBridges, revisioned, '6');
  assert.deepEqual(
    replaced.releases.deployments.map(item => [item.deploymentId, item.deploymentType, item.label]),
    [
      ['dep-legacy', 'oxide-app', 'dep-legacy'],
      ['dep-v6', 'oxide-bridge', 'v6.0.0'],
    ],
  );
  assert.equal(replaced.release.revisions!.length, (appRevisions as Json[]).length + 1);
  const recorded = replaced.release.revisions!.at(-1) as unknown as Json & { bridges: Json[] };
  assert.equal(recorded.deploymentType, 'oxide-app');
  assert.deepEqual(
    recorded.bridges.map(item => [item.bridgeId, ...gadgets.map(name => name in item)]),
    [
      ['brg-dai-v6', true, true, true, true],
      ['brg-steakusdc-v6', true, true, true, true],
      ['brg-susds-v6', true, true, true, true],
    ],
  );
  // A bridge deployment cannot take the ID of the backfilled history.
  assert.throws(
    () => upsertRelease(prodBridges, bridgeEntry('dep-legacy', hex('1', 40)), '6'),
    /dep-legacy is a backfilled earlier release; give the deployment another ID/,
  );
});

// The command against a fake S3: which public files a bridge deployment writes, and which it never touches.
test('publishing a bridge deployment writes only the bridges files, beside the app views of prod', t => {
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-manifest-test-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const catalog = fakeAws(fake);
  const { ref: bridgeRef } = addBridge(catalog, 'brg-dai-v7');
  const compose = (deploymentId: string, portal: string) =>
    catalog.addRecord(entryUnit, deploymentId, {
      stage: 'composed',
      requires: { 'bridge:dai': dependsOn(catalog, 'exact', bridgeRef) },
      entry: { ...bridgeEntry(deploymentId, portal), warnings: ['rollup-not-canonical'] },
    });
  const publish = (deploymentId: string, bump = 'patch') =>
    spawnSync(process.execPath, [cli, 'publish_deployment_manifest', deploymentId, '6', bucket, 'dev', '--bump', bump], {
      encoding: 'utf8',
      env: { ...process.env, ...catalog.env, TARGET_ENVIRONMENT: 'dev', AWS_REGION: 'eu-west-2' },
    });
  const bridgesReleases = 'manifest/v6/dev/bridges/releases.json';
  const bridgesCurrent = 'manifest/v6/dev/bridges/current.json';
  // The files that the app pipeline published before the split.
  const appFiles: Record<string, unknown> = {
    'manifest/v6/dev/releases.json': { schemaVersion: '5', deployments: [{ deploymentId: 'dep-v6', label: 'dep-v6' }] },
    'manifest/v6/dev/apps/releases.json': { schemaVersion: '5', deployments: [{ deploymentId: 'dep-v6', label: 'v6.0.0' }] },
    'manifest/v6/dev/apps/current.json': { deploymentId: 'dep-v6', label: 'v6.0.0' },
  };
  catalog.overwrite(bridgesReleases, Buffer.from(`${JSON.stringify(prodBridges, null, 2)}\n`));
  for (const [key, value] of Object.entries(appFiles)) catalog.overwrite(key, Buffer.from(JSON.stringify(value)));
  const publicFiles = () =>
    catalog
      .keys()
      .filter(key => key.startsWith('manifest/'))
      .sort();
  const before = publicFiles();

  compose('dep-v7', hex('1', 40));
  let result = publish('dep-v7');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(publicFiles(), [...before, bridgesCurrent].sort());
  for (const [key, value] of Object.entries(appFiles)) assert.deepEqual(catalog.read(key), value, `${key} is unchanged`);
  const releases = catalog.read(bridgesReleases) as { deployments: Json[] };
  assert.deepEqual(releases.deployments.slice(0, 2), prodBridges.deployments);
  assert.deepEqual(
    releases.deployments.map(item => item.label),
    ['dep-legacy', 'v6.0.0', 'v6.0.1'],
  );
  assert.equal(catalog.read(bridgesCurrent).label, 'v6.0.1');
  assert.ok(!Object.hasOwn(catalog.read(bridgesCurrent), 'warnings'));
  assert.match(result.stdout, /Published: https:\/\/oxide\.dev\.zk\.money\/v6\/dev\/bridges\/releases\.json/);
  assert.doesNotMatch(result.stdout, /v6\/dev\/releases\.json|apps\//);

  // Republishing an unchanged entry leaves every file as it is.
  result = publish('dep-v7');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unchanged: https:\/\/oxide\.dev\.zk\.money\/v6\/dev\/bridges\/releases\.json/);
  assert.doesNotMatch(result.stdout, /Published/);

  // A later bridge deployment with a minor bump takes the next minor label and becomes current.
  compose('dep-v8', hex('2', 40));
  result = publish('dep-v8', 'minor');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    (catalog.read(bridgesReleases).deployments as Json[]).map(item => item.label),
    ['dep-legacy', 'v6.0.0', 'v6.0.1', 'v6.1.0'],
  );
  assert.equal(catalog.read(bridgesCurrent).deploymentId, 'dep-v8');
  for (const [key, value] of Object.entries(appFiles)) assert.deepEqual(catalog.read(key), value, `${key} is unchanged`);
});
