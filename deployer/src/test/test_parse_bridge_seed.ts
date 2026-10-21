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

test('every seed pins an ETH/USD feed, also when withdrawal subsidy is disabled', () => {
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
    /invalid withdrawalPriceFeedCodeHash/,
  );
  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...deployment, withdrawalPriceFeedAddress: null } }),
    /invalid withdrawalPriceFeedAddress/,
  );
});

test('a seed names its bridge factory and the Portal transaction cap', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  const original = parseSeedDocument(source);
  assert.equal(original.deployment.bridgeFactory, 'bfc-v1');
  assert.equal(original.deployment.txAmountCap, '5166000000000000000000');

  const refactored = parseSeedDocument({ ...source, deployment: { ...source.deployment, bridgeFactory: 'bfc-v2' } });
  assert.notEqual(deploymentSeedSha256(refactored), deploymentSeedSha256(original));
  const recapped = parseSeedDocument({ ...source, deployment: { ...source.deployment, txAmountCap: '1' } });
  assert.notEqual(deploymentSeedSha256(recapped), deploymentSeedSha256(original));

  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...source.deployment, bridgeFactory: 'BFC_V1' } }),
    /bridgeFactory must be a lowercase DNS label/,
  );
  for (const txAmountCap of ['0', (2n ** 128n).toString()]) {
    assert.throws(
      () => parseSeedDocument({ ...source, deployment: { ...source.deployment, txAmountCap } }),
      /txAmountCap must be a nonzero uint128/,
    );
  }
  const { txAmountCap: _cap, ...uncapped } = source.deployment;
  assert.throws(() => parseSeedDocument({ ...source, deployment: uncapped }), /invalid txAmountCap/);
  // The TEE contracts and the FPC funding cut moved to the bridge factory or out of the Portal.
  for (const field of ['fpcFundingCut', 'teeAttestation']) {
    assert.throws(
      () => parseSeedDocument({ ...source, deployment: { ...source.deployment, [field]: '0' } }),
      new RegExp(`bridge seed has fields it must not carry: ${field}`),
    );
  }
});

test('a plain seed needs a withdrawal fee', () => {
  const source = JSON.parse(
    readFileSync(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'), 'utf8'),
  );
  const { withdrawalFee: _fee, ...feeless } = source.deployment;
  assert.throws(() => parseSeedDocument({ ...source, deployment: feeless }), /withdrawalFee/);
});

test('a bridge seed carries no withdrawal executor of its own', () => {
  const source = JSON.parse(
    readFileSync(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'), 'utf8'),
  );
  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...source.deployment, withdrawalExecutor: { kind: 'sky' } } }),
    /bridge seed has fields it must not carry: withdrawalExecutor/,
  );
});

test('a bridge seed names its ClaimFPC outside the deployment identity', () => {
  const source = JSON.parse(
    readFileSync(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'), 'utf8'),
  );
  const original = parseSeedDocument(source);
  const salt = `0x${'1'.repeat(64)}`;
  const moved = parseSeedDocument({ ...source, claimFpc: { ...source.claimFpc, salt } });
  assert.equal(moved.claimFpc.salt, salt);
  assert.equal(deploymentSeedSha256(moved), deploymentSeedSha256(original));

  const { claimFpc: _claimFpc, ...unnamed } = source;
  assert.throws(() => parseSeedDocument(unnamed), /must contain deployment, policies, token, and claimFpc/);
  assert.throws(
    () => parseSeedDocument({ ...source, claimFpc: { ...source.claimFpc, password: 'secret' } }),
    /claimFpc must contain only classId, salt, and passwordHash/,
  );
  for (const field of ['classId', 'salt', 'passwordHash']) {
    assert.throws(
      () => parseSeedDocument({ ...source, claimFpc: { ...source.claimFpc, [field]: `PENDING_${field}` } }),
      new RegExp(`invalid claimFpc.${field}`),
    );
  }
  assert.throws(
    () => parseSeedDocument({ ...source, claimFpc: { ...source.claimFpc, classId: `0x${'0'.repeat(64)}` } }),
    /claimFpc.classId must be nonzero/,
  );
});
