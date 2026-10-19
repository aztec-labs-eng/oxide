import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { deploymentSeedSha256, parseSeedDocument } from '../bridge/parse_bridge_seed.js';
import { root } from '../lib/commands.js';

test('bridge deployment identity ignores policy revisions', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  const original = parseSeedDocument(source);
  const repriced = parseSeedDocument({
    ...source,
    policies: { ...source.policies, pricing: { ...source.policies.pricing, subsidyPerProverClaim: '1' } },
  });
  assert.equal(deploymentSeedSha256(repriced), deploymentSeedSha256(original));

  const redeployed = parseSeedDocument({ ...source, deployment: { ...source.deployment, rate: '1' } });
  assert.notEqual(deploymentSeedSha256(redeployed), deploymentSeedSha256(original));
  const renamed = parseSeedDocument({ ...source, token: { ...source.token, symbol: 'NEW' } });
  assert.equal(deploymentSeedSha256(renamed), deploymentSeedSha256(original));

  assert.throws(
    () =>
      parseSeedDocument({
        ...source,
        deployment: { ...source.deployment, subsidyOwner: source.deployment.underlyingAddress },
      }),
    /bridge seed has fields it must not carry: subsidyOwner/,
  );

  assert.throws(
    () => parseSeedDocument({ ...source, token: { ...source.token, decimals: 256 } }),
    /bridge token decimals/,
  );
  assert.throws(
    () => parseSeedDocument({ ...source, token: { ...source.token, symbol: 'PENDING_L2_TOKEN_SYMBOL' } }),
    /bridge token symbol must be reviewed/,
  );

  assert.throws(
    () =>
      parseSeedDocument({
        ...source,
        policies: { ...source.policies, deposits: { ...source.policies.deposits, maxSubsidyPerOperation: (2n ** 128n).toString() } },
      }),
    /deposit policy fields must fit uint128/,
  );
});

test('a pinned ETH/USD feed remains available when withdrawal subsidy is disabled', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  const deployment = { ...source.deployment, withdrawalSubsidyEnabled: false };
  const document = parseSeedDocument({ ...source, deployment });
  assert.equal(document.deployment.withdrawalPriceFeedAddress, deployment.withdrawalPriceFeedAddress);
  assert.equal(document.deployment.withdrawalPriceFeedCodeHash, deployment.withdrawalPriceFeedCodeHash);
  assert.throws(
    () =>
      parseSeedDocument({
        ...source,
        deployment: {
          ...deployment,
          withdrawalPriceFeedCodeHash: null,
        },
      }),
    /withdrawal price feed address and code hash must be paired/,
  );
});

test('a seed can pin an existing CertManager and NitroValidator', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  const pin = (digit: string) => ({ address: `0x${digit.repeat(40)}`, codeHash: `0x${digit.repeat(64)}` });
  const teeAttestation = { certManager: pin('a'), nitroValidator: pin('b') };
  const original = parseSeedDocument(source);
  assert.equal(original.deployment.teeAttestation, undefined);
  const pinned = parseSeedDocument({ ...source, deployment: { ...source.deployment, teeAttestation } });
  assert.deepEqual(pinned.deployment.teeAttestation, teeAttestation);
  assert.notEqual(deploymentSeedSha256(pinned), deploymentSeedSha256(original));

  assert.throws(
    () =>
      parseSeedDocument({
        ...source,
        deployment: { ...source.deployment, teeAttestation: { certManager: pin('a') } },
      }),
    /teeAttestation must contain certManager and nitroValidator/,
  );
  assert.throws(
    () =>
      parseSeedDocument({
        ...source,
        deployment: {
          ...source.deployment,
          teeAttestation: { ...teeAttestation, nitroValidator: { address: '0x1', codeHash: pin('b').codeHash } },
        },
      }),
    /teeAttestation.nitroValidator.address/,
  );
});
