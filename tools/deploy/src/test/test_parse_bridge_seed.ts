import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { root } from '../lib/commands.js';
import { deploymentSeedSha256, parseSeedDocument } from '../bridge/parse_bridge_seed.js';

test('bridge deployment identity ignores policy revisions', () => {
  const file = path.join(root, 'deployments/seeds/dev/brg-v1.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  const original = parseSeedDocument(source);
  const repriced = parseSeedDocument({ ...source, policies: { ...source.policies,
    pricing: { ...source.policies.pricing, subsidyPerProverClaim: '1' } } });
  assert.equal(deploymentSeedSha256(repriced), deploymentSeedSha256(original));

  const redeployed = parseSeedDocument({ ...source, deployment: { ...source.deployment, rate: '1' } });
  assert.notEqual(deploymentSeedSha256(redeployed), deploymentSeedSha256(original));
  const renamed = parseSeedDocument({ ...source, token: { ...source.token, symbol: 'NEW' } });
  assert.equal(deploymentSeedSha256(renamed), deploymentSeedSha256(original));

  assert.throws(() => parseSeedDocument({ ...source,
    token: { ...source.token, decimals: 256 } }), /bridge token decimals/);
  assert.throws(() => parseSeedDocument({ ...source,
    token: { ...source.token, symbol: 'PENDING_L2_TOKEN_SYMBOL' } }), /bridge token symbol must be reviewed/);

  assert.throws(() => parseSeedDocument({ ...source, policies: { ...source.policies,
    deposits: { ...source.policies.deposits, max: (2n ** 128n).toString() } } }),
  /deposit policy fields must fit uint128/);
});

test('every checked-in dev bridge seed has deployment, policies, and token metadata', () => {
  const directory = path.join(root, 'deployments/seeds/dev');
  const files = readdirSync(directory).filter(name => name.endsWith('.json'));
  assert.deepEqual(files, ['brg-v1.json']);
  for (const file of files) {
    const document = parseSeedDocument(JSON.parse(readFileSync(path.join(directory, file), 'utf8')));
    assert.match(deploymentSeedSha256(document), /^[a-f0-9]{64}$/);
  }
});
