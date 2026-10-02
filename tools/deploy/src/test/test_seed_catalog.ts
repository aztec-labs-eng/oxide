import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { root } from '../lib/commands.js';
import { deploymentSeedSha256, parseSeedDocument } from '../seed_catalog.js';

test('bridge deployment identity ignores policy revisions', () => {
  const file = path.join(root, 'deployments/seeds/dev/brg-008.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  const original = parseSeedDocument(source);
  const repriced = parseSeedDocument({ ...source, policies: { ...source.policies,
    pricing: { ...source.policies.pricing, subsidyPerProverClaim: '1' } } });
  assert.equal(deploymentSeedSha256(repriced), deploymentSeedSha256(original));

  const redeployed = parseSeedDocument({ ...source, deployment: { ...source.deployment, rate: '1' } });
  assert.notEqual(deploymentSeedSha256(redeployed), deploymentSeedSha256(original));

  assert.throws(() => parseSeedDocument({ ...source, policies: { ...source.policies,
    deposits: { ...source.policies.deposits, max: (2n ** 128n).toString() } } }),
  /deposit policy fields must fit uint128/);
});
