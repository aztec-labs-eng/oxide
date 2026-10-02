import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicReleasePrefix, upsertRelease, type PublicRelease } from '../publish_deployment_manifest.js';

const release = (deploymentId: string, portal: string, updatedAt = 'first') =>
  ({ label: 'v1', deploymentId, portal, updatedAt }) as PublicRelease;

test('public releases keep other deployments and replace a revised deployment by ID', () => {
  const first = release('dep-008', '0x008');
  const second = release('dep-010', '0x010');
  assert.deepEqual(upsertRelease([], first), [first]);
  assert.deepEqual(upsertRelease([second], first), [first, second]);
  const revised = release('dep-008', '0x008', 'later');
  assert.deepEqual(upsertRelease([first, second], revised), [revised, second]);
});

test('public releases reject a wrong label or duplicate deployment ID', () => {
  const first = release('dep-008', '0x008');
  assert.throws(() => upsertRelease([{ ...first, label: 'v2' }], first), /another label/);
  assert.throws(() => upsertRelease([first, first], first), /duplicate deployment/);
});

test('deployment type selects its public release path', () => {
  assert.equal(publicReleasePrefix('v1', 'dev', 'oxide-full'), 'manifest/v1/dev');
  assert.equal(publicReleasePrefix('v2', 'dev', 'oxide-bridge'), 'manifest/v2/dev/bridges');
  assert.equal(publicReleasePrefix('v3', 'dev', 'oxide-relayed'), 'manifest/v3/dev/relayed-bridges');
  assert.throws(() => publicReleasePrefix('release', 'dev', 'oxide-full'), /release label/);
});
