import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Entry } from '../composer/compose_deployment.js';
import { type LegacySource, backfillReleases, legacyRelease } from '../composer/backfill_legacy_release.js';
import { upsertRelease } from '../composer/publish_deployment_manifest.js';
import { hex } from './fixtures.js';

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
  legacyRelease(source(deployments), labels, 'dep-legacy', '1', 11155111);

// What a client that reads each bridge as the deployment fields with the bridge fields over them sees.
function flatten(release: Json): Json[] {
  const { bridges, ...deployment } = release as Json & { bridges: Json[] };
  return bridges.map(bridge => ({ ...deployment, ...bridge }));
}

test('a backfill lists the earlier entries as one app deployment whose bridges give each entry back', () => {
  const release = build() as unknown as Json;
  assert.equal(release.deploymentId, 'dep-legacy');
  assert.equal(release.deploymentType, 'oxide-app');
  assert.equal(release.label, 'v1.0.0');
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
    { ...daiFields, legacyLabel: 'v12', deploymentId: undefined, deploymentType: undefined, label: undefined, legacySource: undefined },
  );
  assert.equal(second!.legacyLabel, 'v12-sky');
  for (const [name, value] of Object.entries(skyFields)) assert.deepEqual(second![name], value, name);
  // A field that only one entry has stays on that entry's bridge.
  assert.equal(first!.registrationController, dai.registrationController);
  assert.equal(second!.registrationController, undefined);
});

test('a backfill takes only listed, complete entries on the environment chain', () => {
  assert.throws(() => legacyRelease(source([dai], '5'), ['v12'], 'dep-legacy', '1', 11155111), /schema version 4/);
  assert.throws(() => build([dai], ['v12', 'v13']), /lists 0 entries with label v13/);
  assert.throws(() => build([dai, { ...dai }], ['v12']), /lists 2 entries with label v12/);
  assert.throws(() => build([dai], ['v12', 'v12']), /give each earlier label once/);
  assert.throws(() => build([{ ...dai, l2Token: '' }], ['v12']), /v12 has no l2Token/);
  assert.throws(() => build([{ ...dai, portal: 'nope' }], ['v12']), /v12 portal/);
  assert.throws(() => build([{ ...dai, chainId: '1' }], ['v12']), /on chain 1, not 11155111/);
  assert.throws(() => build([dai, { ...sky, portal: dai.portal }]), /same Portal/);
  assert.throws(() => legacyRelease(source([dai]), ['v12'], 'Not_An_ID', '1', 11155111), /lowercase DNS label/);
});

test('a backfill is the first release, and the next deployment of this pipeline keeps it and follows it', () => {
  const release = build();
  const releases = backfillReleases(undefined, release);
  assert.deepEqual(backfillReleases({ schemaVersion: '5', deployments: [] }, release), releases);
  assert.deepEqual(backfillReleases([], release), releases);
  assert.throws(
    () => backfillReleases({ schemaVersion: '5', deployments: [{ deploymentId: 'dep-v1' }] }, release),
    /already has releases/,
  );
  const next = { deploymentId: 'dep-v1', bridges: [{ portal: hex('9', 40) }] } as unknown as Entry;
  const published = upsertRelease(releases, next, '1');
  assert.equal(published.release.label, 'v1.0.1');
  assert.deepEqual(published.releases.deployments[0], release);
  // A deployment with the backfill's ID would replace the earlier Portals, so the publisher refuses it.
  const reused = { deploymentId: 'dep-legacy', bridges: [{ portal: hex('8', 40) }] } as unknown as Entry;
  assert.throws(() => upsertRelease(published.releases, reused, '1'), /dep-legacy is a backfilled earlier release/);
});
