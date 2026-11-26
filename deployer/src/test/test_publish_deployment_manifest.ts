import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type DeploymentType, type Entry, entryUnit } from '../composer/compose_deployment.js';
import {
  type PublicRelease,
  bridgeView,
  publicEnvironmentPrefix,
  publicReleasePrefix,
  upsertBridgeView,
  upsertEnvironmentRelease,
  upsertRelease,
} from '../composer/publish_deployment_manifest.js';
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
  const input = { ...channelEntry('dep-v10', '0xBB'), warnings: ['funded-deposit-smoke-skipped'] };
  const oldCategory = { ...release('dep-v8', 'v1.0.0'), warnings: ['rollup-not-canonical'] };
  const category = upsertRelease({ schemaVersion: '5', deployments: [oldCategory] }, input, '1');
  assert.ok(category.releases.deployments.every(item => !Object.hasOwn(item, 'warnings')));
  assert.ok(!Object.hasOwn(category.release, 'warnings'));

  const oldEnvironment = { ...listed('dep-v8', '0xAA'), warnings: ['portal-frozen'] };
  const environment = upsertEnvironmentRelease({ schemaVersion: '5', deployments: [oldEnvironment] }, input);
  assert.ok(environment.releases.deployments.every(item => !Object.hasOwn(item, 'warnings')));
  assert.ok(!Object.hasOwn(environment.release, 'warnings'));
  assert.deepEqual(input.warnings, ['funded-deposit-smoke-skipped']);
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
  assert.equal(publicReleasePrefix('1', 'dev', 'oxide-app'), 'manifest/v1/dev/apps');
  assert.equal(publicReleasePrefix('2', 'dev', 'oxide-bridge'), 'manifest/v2/dev/bridges');
  assert.throws(() => publicReleasePrefix('v1', 'dev', 'oxide-app'), /major version/);
  assert.throws(() => publicReleasePrefix('1', 'dev', 'oxide-relayed' as DeploymentType), /unknown deployment type/);
});

// An entry with a channel, as the composer builds it for a bridge or app deployment.
const channelEntry = (deploymentId: string, portal: string | string[], updatedAt = 'first') =>
  ({
    deploymentId,
    bridges: (Array.isArray(portal) ? portal : [portal]).map(item => ({ portal: item })),
    withdrawalProtocol: 'l1-operation',
    updatedAt,
  }) as unknown as Entry;
const listed = (deploymentId: string, portal: string | string[], updatedAt = 'first') =>
  ({ ...channelEntry(deploymentId, portal, updatedAt), label: deploymentId, revisions: [] }) as PublicRelease;
const empty = { schemaVersion: '5', deployments: [] };

test('the environment list has one entry per deployment, labelled by deployment ID', () => {
  const first = upsertEnvironmentRelease(empty, channelEntry('dep-v8', '0xAA'));
  assert.deepEqual(first, {
    releases: { schemaVersion: '5', deployments: [listed('dep-v8', '0xAA')] },
    release: listed('dep-v8', '0xAA'),
  });
  // The same deployment on its Portal replaces its entry in place, whatever the hex case.
  const replaced = upsertEnvironmentRelease(first.releases, channelEntry('dep-v8', '0xaa', 'later'));
  assert.deepEqual(replaced.releases.deployments, [listed('dep-v8', '0xaa', 'later')]);
  // Another Portal is another entry, sorted by deployment ID.
  const second = upsertEnvironmentRelease(first.releases, channelEntry('dep-v10', '0xBB'));
  assert.deepEqual(
    second.releases.deployments.map(item => item.label),
    ['dep-v8', 'dep-v10'],
  );
  // A deployment can gain a Portal.
  const grown = upsertEnvironmentRelease(second.releases, channelEntry('dep-v8', ['0xAA', '0xCC'], 'later'));
  assert.deepEqual(grown.releases.deployments[0], listed('dep-v8', ['0xAA', '0xCC'], 'later'));
});

test('republishing keeps the revisions and adds the values each update overwrote or removed', () => {
  const published = (forwardingTable: string, updatedAt: string, gitSha: string) =>
    ({ ...channelEntry('dep-v8', '0xAA', updatedAt), gitSha, forwardingTable }) as unknown as Entry;
  // A release published before revisions existed starts with none.
  const { revisions: _none, ...stored } = { ...published('0x01', 'first', 'sha-1'), label: 'v1.0.0', revisions: [] };
  const second = upsertRelease({ schemaVersion: '5', deployments: [stored] }, published('0x02', 'second', 'sha-2'), '1');
  assert.deepEqual(second.release.revisions, [{ updatedAt: 'first', gitSha: 'sha-1', forwardingTable: '0x01' }]);
  // An update that changes only publication fields adds no revision.
  const same = upsertRelease(second.releases, published('0x02', 'third', 'sha-3'), '1');
  assert.deepEqual(same.release.revisions, second.release.revisions);
  const fourth = upsertRelease(same.releases, published('0x04', 'fourth', 'sha-4'), '1');
  assert.deepEqual(fourth.release.revisions, [
    { updatedAt: 'first', gitSha: 'sha-1', forwardingTable: '0x01' },
    { updatedAt: 'third', gitSha: 'sha-3', forwardingTable: '0x02' },
  ]);
  assert.equal((fourth.release as unknown as { forwardingTable: string }).forwardingTable, '0x04');
  assert.equal(fourth.release.label, 'v1.0.0');

  // The environment list keeps the same history.
  const environment = upsertEnvironmentRelease(
    upsertEnvironmentRelease(empty, published('0x01', 'first', 'sha-1')).releases,
    published('0x02', 'second', 'sha-2'),
  );
  assert.deepEqual(environment.release.revisions, [{ updatedAt: 'first', gitSha: 'sha-1', forwardingTable: '0x01' }]);
});

test('the environment list lists a kept bridge under every deployment, and rejects a deployment that drops a Portal', () => {
  const { releases } = upsertEnvironmentRelease(empty, channelEntry('dep-v8', '0xAA'));
  const kept = upsertEnvironmentRelease(releases, channelEntry('dep-v9', ['0xBB', '0xaa']));
  assert.deepEqual(kept.releases.deployments, [listed('dep-v8', '0xAA'), listed('dep-v9', ['0xBB', '0xaa'])]);
  assert.throws(
    () => upsertEnvironmentRelease(releases, channelEntry('dep-v8', '0xBB')),
    /dep-v8 is already listed for Portals 0xaa/,
  );
  assert.throws(() => upsertEnvironmentRelease(empty, entry('dep-v8')), /dep-v8 has no channel/);
});

test('the environment list must be a schema 5 envelope with deployment-ID labels', () => {
  const next = channelEntry('dep-v10', '0xCC');
  assert.throws(() => upsertEnvironmentRelease([], next), /environment releases must be an object/);
  assert.throws(
    () => upsertEnvironmentRelease({ schemaVersion: '3', deployments: [] }, next),
    /unsupported schemaVersion/,
  );
  assert.throws(() => upsertEnvironmentRelease({ schemaVersion: '5' }, next), /deployments must be an array/);
  assert.throws(
    () =>
      upsertEnvironmentRelease(
        { schemaVersion: '5', deployments: [{ ...listed('dep-v8', '0xAA'), label: 'v1.0.0' }] },
        next,
      ),
    /not labelled by its deployment ID/,
  );
});

// The command against a fake S3: which public files each kind of deployment writes, and which it never touches.
test('publishing a bridge deployment writes the bridges files, and the environment list when it has a channel', t => {
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-manifest-test-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const catalog = fakeAws(fake);
  const { ref: bridgeRef } = addBridge(catalog, 'brg-v7');
  const compose = (deploymentId: string, deploymentType: DeploymentType, portal: string, channel: boolean) =>
    catalog.addRecord(entryUnit, deploymentId, {
      stage: 'composed',
      requires: { bridge: dependsOn(catalog, 'exact', bridgeRef) },
      entry: {
        deploymentId,
        deploymentType,
        warnings: ['rollup-not-canonical'],
        gitSha: 'a'.repeat(40),
        deployedAt: 'first',
        updatedAt: 'first',
        bridges: [{ bridgeId: 'brg-v7', portal }],
        ...(channel ? { withdrawalProtocol: 'l1-operation' } : {}),
      },
    });
  const publish = (deploymentId: string) =>
    spawnSync(process.execPath, [cli, 'publish_deployment_manifest', deploymentId, '1', bucket, 'dev'], {
      encoding: 'utf8',
      env: { ...process.env, ...catalog.env, TARGET_ENVIRONMENT: 'dev', AWS_REGION: 'eu-west-2' },
    });
  const publicKeys = () =>
    catalog
      .keys()
      .filter(key => key.startsWith('manifest/'))
      .sort();
  const read = (key: string) => catalog.read(key);
  const labels = (key: string) => (read(key).deployments as Json[]).map(item => item.label);
  const bridges = ['manifest/v1/dev/bridges/current.json', 'manifest/v1/dev/bridges/releases.json'];
  const environment = 'manifest/v1/dev/releases.json';

  // A bridge without a channel: the bridges files only.
  compose('dep-v7', 'oxide-bridge', hex('1', 40), false);
  let result = publish('dep-v7');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(publicKeys(), bridges);
  assert.match(result.stdout, /Published: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/releases\.json/);
  assert.match(result.stdout, /Published: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/current\.json/);
  assert.equal(read(bridges[0]!).label, 'v1.0.0');
  assert.ok(!Object.hasOwn(read(bridges[0]!), 'warnings'));
  assert.ok((read(bridges[1]!).deployments as Json[]).every(item => !Object.hasOwn(item, 'warnings')));

  // A bridge with a channel: the bridges files and the environment list, labelled by deployment ID.
  compose('dep-v8', 'oxide-bridge', hex('2', 40), true);
  result = publish('dep-v8');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(publicKeys(), [...bridges, environment]);
  assert.deepEqual(labels(bridges[1]!), ['v1.0.0', 'v1.0.1']);
  assert.equal(read(bridges[0]!).label, 'v1.0.1');
  assert.deepEqual(labels(environment), ['dep-v8']);
  assert.ok((read(environment).deployments as Json[]).every(item => !Object.hasOwn(item, 'warnings')));
  assert.match(result.stdout, /Published: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/releases\.json/);

  // An app deployment cannot join: its bridge view would mirror the app list into bridges files that list bridge
  // deployments, which number their labels apart. Nothing changes.
  compose('dep-v9', 'oxide-app', hex('3', 40), true);
  const listedBefore = publicKeys().map(key => [key, JSON.stringify(read(key))]);
  result = publish('dep-v9');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the bridges file lists bridge deployments, so it cannot mirror the app list/);
  assert.deepEqual(
    publicKeys().map(key => [key, JSON.stringify(read(key))]),
    listedBefore,
  );

  // Republishing an unchanged entry leaves every file as it is.
  result = publish('dep-v8');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unchanged: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/releases\.json/);
  assert.match(result.stdout, /Unchanged: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/releases\.json/);
  assert.doesNotMatch(result.stdout, /Published/);

  // A later deployment that keeps dep-v8's bridge lists its Portal too.
  compose('dep-v10', 'oxide-bridge', hex('2', 40), true);
  result = publish('dep-v10');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(labels(environment), ['dep-v8', 'dep-v10']);

  // A deployment that drops a Portal it listed is rejected before any file changes.
  compose('dep-v8', 'oxide-bridge', hex('4', 40), true);
  const before = publicKeys().map(key => [key, JSON.stringify(read(key))]);
  result = publish('dep-v8');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dep-v8 is already listed for Portals/);
  assert.deepEqual(
    publicKeys().map(key => [key, JSON.stringify(read(key))]),
    before,
  );
});

// An app release as the publisher stores it, with app fields at both levels.
const appRelease = (deploymentId: string, label: string, values: Json = {}) =>
  ({
    deploymentId,
    deploymentType: 'oxide-app',
    gitSha: 'a'.repeat(40),
    deployedAt: 'first',
    updatedAt: 'first',
    portalFactory: hex('6', 40),
    portalOwner: hex('4', 40),
    bridges: [{ key: 'dai', bridgeId: 'brg-v7', portal: hex('3', 40), depositSIPAImplementation: hex('9', 40) }],
    operationExecutor: hex('b', 40),
    withdrawalProtocol: 'l1-operation',
    nameRegistry: hex('d', 40),
    features: { 'fea-sky': { project: 'sky' } },
    label,
    revisions: [],
    ...values,
  }) as unknown as PublicRelease;

test('a bridge view keeps the ID, the label, the shared bridge fields and the keyed bridges, and drops the app fields', () => {
  const revisions = [
    { updatedAt: 'zero', gitSha: 'sha-0', nameRegistry: hex('e', 40) },
    {
      updatedAt: 'one',
      gitSha: 'sha-1',
      operationExecutor: hex('c', 40),
      bridges: [{ bridgeId: 'brg-v7', key: 'dai', depositSIPAImplementation: hex('8', 40) }],
    },
    {
      updatedAt: 'two',
      gitSha: 'sha-2',
      nameRegistry: hex('f', 40),
      portalOwner: hex('5', 40),
      bridges: [
        { bridgeId: 'brg-v7', key: 'dai', stablecoinWithdrawalExecutor: hex('2', 40) },
        { bridgeId: 'brg-v8', key: 'susds', depositSIPAImplementation: hex('7', 40) },
      ],
    },
  ];
  assert.deepEqual(bridgeView(appRelease('dep-v9', 'v1.0.0', { revisions })), {
    deploymentId: 'dep-v9',
    deploymentType: 'oxide-app',
    gitSha: 'a'.repeat(40),
    deployedAt: 'first',
    updatedAt: 'first',
    portalFactory: hex('6', 40),
    portalOwner: hex('4', 40),
    bridges: [{ key: 'dai', bridgeId: 'brg-v7', portal: hex('3', 40) }],
    label: 'v1.0.0',
    // A revision that changed only app fields is left out, and so is a bridge that changed only app fields.
    revisions: [
      {
        updatedAt: 'two',
        gitSha: 'sha-2',
        portalOwner: hex('5', 40),
        bridges: [{ bridgeId: 'brg-v7', key: 'dai', stablecoinWithdrawalExecutor: hex('2', 40) }],
      },
    ],
  });
});

test('the bridges file keeps the label of each app release, and a republication replaces its view', () => {
  const first = upsertBridgeView(empty, bridgeView(appRelease('dep-v9', 'v1.0.0'))).releases;
  const second = upsertBridgeView(first, bridgeView(appRelease('dep-v10', 'v1.0.1'))).releases;
  assert.deepEqual(
    second.deployments.map(item => [item.deploymentId, item.label]),
    [
      ['dep-v9', 'v1.0.0'],
      ['dep-v10', 'v1.0.1'],
    ],
  );
  const later = bridgeView(appRelease('dep-v9', 'v1.0.0', { updatedAt: 'later', portalOwner: hex('5', 40) }));
  assert.deepEqual(upsertBridgeView(second, later), {
    releases: { schemaVersion: '5', deployments: [later, second.deployments[1]] },
    view: later,
  });
  assert.throws(
    () => upsertBridgeView(second, bridgeView(appRelease('dep-v11', 'v1.0.1'))),
    /already lists label v1.0.1 for another deployment/,
  );
  assert.throws(
    () =>
      upsertBridgeView(
        { schemaVersion: '5', deployments: [release('dep-v7', 'v1.0.0')] },
        bridgeView(appRelease('dep-v9', 'v1.0.0')),
      ),
    /lists bridge deployments, so it cannot mirror the app list/,
  );
});

test('republishing an entry composed before the backfilled fields keeps the stored values in their places', () => {
  const bridge = {
    key: 'dai',
    bridgeId: 'brg-v7',
    underlying: hex('5', 40),
    portal: hex('3', 40),
    l2Token: hex('2', 64),
  };
  // As the backfill stores it: each value after the field it describes.
  const backfilledBridge = {
    key: 'dai',
    bridgeId: 'brg-v7',
    underlying: hex('5', 40),
    underlyingCodeHash: hex('c', 64),
    portal: hex('3', 40),
    portalCodeHash: hex('a', 64),
    l2Token: hex('2', 64),
  };
  const backfilled = bridgeView(appRelease('dep-v9', 'v1.0.0', { bridges: [backfilledBridge] }));
  const { portalOwner: _owner, ...older } = appRelease('dep-v9', 'v1.0.0', { updatedAt: 'later', bridges: [bridge] });
  const stored = upsertBridgeView(empty, backfilled).releases;
  const republished = upsertBridgeView(stored, bridgeView(older as unknown as PublicRelease)).view;
  assert.equal(JSON.stringify(republished), JSON.stringify({ ...backfilled, updatedAt: 'later' }));
  // A newly composed entry names its own values.
  const composed = bridgeView(
    appRelease('dep-v9', 'v1.0.0', {
      portalOwner: hex('5', 40),
      bridges: [{ ...bridge, portalCodeHash: hex('b', 64) }],
    }),
  ) as unknown as { portalOwner: string; bridges: Json[] };
  const { view } = upsertBridgeView(stored, composed as unknown as PublicRelease);
  assert.equal(view.portalOwner, hex('5', 40));
  assert.equal((view.bridges[0] as unknown as Json).portalCodeHash, hex('b', 64));
  assert.equal((view.bridges[0] as unknown as Json).underlyingCodeHash, hex('c', 64));
});

// The command against a fake S3: an app deployment mirrors its bridge view to the bridges files.
test('publishing an app deployment writes the apps files, their bridge view and the environment list', t => {
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-manifest-test-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const catalog = fakeAws(fake);
  const { ref: bridgeRef } = addBridge(catalog, 'brg-v7');
  const compose = (deploymentId: string, deploymentType: DeploymentType, values: Json = {}) =>
    catalog.addRecord(entryUnit, deploymentId, {
      stage: 'composed',
      requires: { bridge: dependsOn(catalog, 'exact', bridgeRef) },
      entry: {
        deploymentId,
        deploymentType,
        warnings: [],
        gitSha: 'a'.repeat(40),
        deployedAt: 'first',
        updatedAt: 'first',
        portalFactory: hex('6', 40),
        portalOwner: hex('4', 40),
        bridges: [{ key: 'dai', bridgeId: 'brg-v7', portal: hex('3', 40), portalCodeHash: hex('a', 64) }],
        withdrawalProtocol: 'l1-operation',
        operationExecutor: hex('b', 40),
        nameRegistry: hex('d', 40),
        ...values,
      },
    });
  const publish = (deploymentId: string) =>
    spawnSync(process.execPath, [cli, 'publish_deployment_manifest', deploymentId, '1', bucket, 'dev'], {
      encoding: 'utf8',
      env: { ...process.env, ...catalog.env, TARGET_ENVIRONMENT: 'dev', AWS_REGION: 'eu-west-2' },
    });
  const read = (key: string) => catalog.read(key);
  const publicKeys = () =>
    catalog
      .keys()
      .filter(key => key.startsWith('manifest/'))
      .sort();
  const bridgesReleases = 'manifest/v1/dev/bridges/releases.json';
  const bridgesCurrent = 'manifest/v1/dev/bridges/current.json';

  compose('dep-v9', 'oxide-app');
  let result = publish('dep-v9');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(publicKeys(), [
    'manifest/v1/dev/apps/current.json',
    'manifest/v1/dev/apps/releases.json',
    bridgesCurrent,
    bridgesReleases,
    'manifest/v1/dev/releases.json',
  ]);
  const view = {
    deploymentId: 'dep-v9',
    deploymentType: 'oxide-app',
    gitSha: 'a'.repeat(40),
    deployedAt: 'first',
    updatedAt: 'first',
    portalFactory: hex('6', 40),
    portalOwner: hex('4', 40),
    bridges: [{ key: 'dai', bridgeId: 'brg-v7', portal: hex('3', 40), portalCodeHash: hex('a', 64) }],
    label: 'v1.0.0',
    revisions: [],
  };
  assert.equal(read('manifest/v1/dev/apps/current.json').label, 'v1.0.0');
  assert.deepEqual(read(bridgesReleases), { schemaVersion: '5', deployments: [view] });
  assert.deepEqual(read(bridgesCurrent), view);
  assert.match(result.stdout, /Published: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/releases\.json/);

  // Republishing an unchanged entry leaves the bridges files as they are.
  result = publish('dep-v9');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unchanged: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/releases\.json/);
  assert.doesNotMatch(result.stdout, /Published/);

  // A later app deployment gets the next label in both lists, and becomes current in both.
  compose('dep-v10', 'oxide-app');
  result = publish('dep-v10');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    (read(bridgesReleases).deployments as Json[]).map(item => item.label),
    ['v1.0.0', 'v1.0.1'],
  );
  assert.equal(read(bridgesCurrent).deploymentId, 'dep-v10');

  // A bridge deployment cannot join bridges files that mirror the app list. Nothing changes.
  compose('dep-v11', 'oxide-bridge', { withdrawalProtocol: undefined });
  const before = publicKeys().map(key => [key, JSON.stringify(read(key))]);
  result = publish('dep-v11');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the bridges file mirrors the app list, so it cannot list bridge deployments/);
  assert.deepEqual(
    publicKeys().map(key => [key, JSON.stringify(read(key))]),
    before,
  );
});
