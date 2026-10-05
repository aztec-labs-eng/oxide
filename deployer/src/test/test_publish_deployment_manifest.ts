import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type PublicRelease, publicReleasePrefix, upsertRelease } from '../composer/publish_deployment_manifest.js';
import type { Entry } from '../composer/compose_deployment.js';

const entry = (deploymentId: string, updatedAt = 'first') =>
  ({ deploymentId, portal: `portal-${deploymentId}`, updatedAt }) as Entry;
const release = (deploymentId: string, label: string, updatedAt = 'first') =>
  ({ ...entry(deploymentId, updatedAt), label }) as PublicRelease;

test('first release in a major path is vX.0.0 regardless of bump', () => {
  const first = entry('dep-v8');
  const result = upsertRelease([], first, '1');
  assert.deepEqual(result, {
    releases: { schemaVersion: '4', deployments: [release('dep-v8', 'v1.0.0')] },
    release: release('dep-v8', 'v1.0.0'),
  });
  assert.equal(upsertRelease({ deployments: [] }, first, '2', 'minor').release.label, 'v2.0.0');
});

test('patch advances the highest version and minor advances its minor number', () => {
  const existing = {
    schemaVersion: '4',
    deployments: [release('dep-v8', 'v1.0.0'), release('dep-v10', 'v1.1.4'), release('dep-v11', 'v1.0.9')],
  };
  const patch = upsertRelease(existing, entry('dep-v12'), '1');
  assert.equal(patch.releases.schemaVersion, '4');
  assert.equal(patch.release.label, 'v1.1.5');
  assert.deepEqual(patch.releases.deployments.slice(0, 3), existing.deployments);
  const minor = upsertRelease(patch.releases, entry('dep-v13'), '1', 'minor');
  assert.equal(minor.release.label, 'v1.2.0');
  assert.equal(upsertRelease(minor.releases, entry('dep-v14'), '1').release.label, 'v1.2.1');
});

test('republishing a deployment ID keeps its label and replaces its entry', () => {
  const first = release('dep-v8', 'v1.1.4');
  const second = release('dep-v10', 'v1.1.5');
  const result = upsertRelease({ schemaVersion: '4', deployments: [first, second] }, entry('dep-v8', 'later'), '1', 'minor');
  assert.deepEqual(result.release, release('dep-v8', 'v1.1.4', 'later'));
  assert.deepEqual(result.releases.deployments, [result.release, second]);
});

test('legacy vX label becomes vX.0.0 when reading an existing flat array', () => {
  const result = upsertRelease([release('dep-v8', 'v1')], entry('dep-v10'), '1');
  assert.equal(result.releases.schemaVersion, '4');
  assert.deepEqual(result.releases.deployments, [release('dep-v8', 'v1.0.0'), release('dep-v10', 'v1.0.1')]);
  const wrapped = upsertRelease({ deployments: [release('dep-v8', 'v1')] }, entry('dep-v10'), '1');
  assert.equal(wrapped.releases.schemaVersion, '4');
  assert.equal(wrapped.release.label, 'v1.0.1');
});

test('public releases reject malformed or conflicting versions', () => {
  const first = entry('dep-v8');
  assert.throws(() => upsertRelease({}, first, '1'), /deployments must be an array/);
  assert.throws(() => upsertRelease({ schemaVersion: '3', deployments: [] }, first, '1'), /unsupported schemaVersion/);
  assert.throws(() => upsertRelease({ deployments: [release('dep-v8', 'v2.0.0')] }, first, '1'), /invalid label/);
  assert.throws(() => upsertRelease({ deployments: [release('dep-v8', 'v1.00.0')] }, first, '1'), /invalid label/);
  assert.throws(() => upsertRelease({ deployments: [release('dep-v8', 'v1.0.0'), release('dep-v8', 'v1.0.1')] }, first, '1'), /duplicate deployment/);
  assert.throws(() => upsertRelease({ deployments: [release('dep-v8', 'v1.0.0'), release('dep-v10', 'v1.0.0')] }, first, '1'), /duplicate label/);
  assert.throws(() => upsertRelease([], first, '01'), /major version/);
  assert.throws(() => upsertRelease([], first, '1', 'major' as 'minor'), /release bump/);
});

test('deployment type and major version select the public release path', () => {
  assert.equal(publicReleasePrefix('1', 'dev', 'oxide-full'), 'manifest/v1/dev');
  assert.equal(publicReleasePrefix('2', 'dev', 'oxide-bridge'), 'manifest/v2/dev/bridges');
  assert.equal(publicReleasePrefix('3', 'dev', 'oxide-relayed'), 'manifest/v3/dev/relayed-bridges');
  assert.throws(() => publicReleasePrefix('v1', 'dev', 'oxide-full'), /major version/);
});
