import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  deploymentSeedBytes,
  deploymentSeedSha256,
  parseSeedDocument,
  readSeedDocument,
  readSeedFile,
  withBridgeFactory,
} from '../bridge/parse_bridge_seed.js';
import { runBridgeFactory, withdrawalSubsidyPricing } from '../bridge/prepare_bridge_inputs.js';
import { root } from '../lib/commands.js';
import { addBridge, memoryStore } from './fixtures.js';

// A seed document of the example seed file, with the bridge factory of a run.
function exampleDocument(file: string) {
  const source = JSON.parse(readFileSync(file, 'utf8'));
  return { ...source, deployment: { ...source.deployment, bridgeFactory: 'bfc-v1' } };
}

test('a seed file does not name its bridge factory, and the published seed does', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const seedFile = readSeedFile('dev', 'example');
  assert.equal('bridgeFactory' in seedFile.deployment, false);
  const document = withBridgeFactory(seedFile, 'bfc-v1');
  assert.deepEqual(document, readSeedDocument('dev', 'example', 'bfc-v1'));
  // The published seed has the fields and the field order of a seed document that names its factory.
  assert.equal(
    deploymentSeedBytes(document).toString(),
    deploymentSeedBytes(parseSeedDocument(exampleDocument(file))).toString(),
  );
  assert.equal(Object.keys(document.deployment)[2], 'bridgeFactory');
  assert.notEqual(deploymentSeedSha256(withBridgeFactory(seedFile, 'bfc-v2')), deploymentSeedSha256(document));
});

test('bridge deployment identity ignores policy revisions', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = exampleDocument(file);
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
  const source = exampleDocument(file);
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

test('each withdrawal subsidy of a bridge takes its own pricing from the seed', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = exampleDocument(file);
  const pricing = {
    ...source.policies.pricing,
    withdrawalSubsidyStartPriceWei: '11',
    maxSubsidyPerWithdrawal: '12',
    stablecoinWithdrawalSubsidyStartPriceWei: '21',
    maxSubsidyPerStablecoinWithdrawal: '22',
    refundSubsidyStartPriceWei: '31',
    maxSubsidyPerRefund: '32',
  };
  const policies = { ...source.policies, pricing };
  const refund = { startPriceWei: '31', maxSubsidy: '32' };
  assert.deepEqual(withdrawalSubsidyPricing(parseSeedDocument({ ...source, policies })), {
    withdrawalFlowPricing: [{ startPriceWei: '11', maxSubsidy: '12' }, refund, refund, refund],
    stablecoinWithdrawalPricing: { startPriceWei: '21', maxSubsidy: '22' },
  });
  for (const field of ['stablecoinWithdrawalSubsidyStartPriceWei', 'maxSubsidyPerStablecoinWithdrawal']) {
    const { [field]: _, ...shared } = pricing;
    assert.throws(
      () => parseSeedDocument({ ...source, policies: { ...source.policies, pricing: shared } }),
      /policies.pricing has missing or unexpected fields/,
    );
  }

  const zero = { startPriceWei: '0', maxSubsidy: '0' };
  const disabled = { ...source.deployment, withdrawalSubsidyEnabled: false };
  assert.deepEqual(withdrawalSubsidyPricing(parseSeedDocument({ ...source, deployment: disabled, policies })), {
    withdrawalFlowPricing: [zero, zero, zero, zero],
    stablecoinWithdrawalPricing: zero,
  });
});

test('a seed names its bridge factory and the Portal transaction cap', () => {
  const file = path.join(root, 'environments/deployments/seeds/dev/bridges/example.json');
  const source = exampleDocument(file);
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
  const source = exampleDocument(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'));
  const { withdrawalFee: _fee, ...feeless } = source.deployment;
  assert.throws(() => parseSeedDocument({ ...source, deployment: feeless }), /withdrawalFee/);
});

test('a bridge seed carries no withdrawal executor of its own', () => {
  const source = exampleDocument(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'));
  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...source.deployment, withdrawalExecutor: { kind: 'sky' } } }),
    /bridge seed has fields it must not carry: withdrawalExecutor/,
  );
});

test('a bridge seed names its ClaimFPC outside the deployment identity', () => {
  const source = exampleDocument(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'));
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

test('a bridge keeps the bridge factory of its current revision, and a new bridge needs one', () => {
  const store = memoryStore();
  addBridge(store, 'brg-v1');
  assert.equal(runBridgeFactory(store, 'brg-v1', undefined), 'bfc-v1');
  assert.equal(runBridgeFactory(store, 'brg-v1', 'bfc-v1'), 'bfc-v1');
  assert.throws(() => runBridgeFactory(store, 'brg-v1', 'bfc-v2'), /belongs to bridge factory bfc-v1, not bfc-v2/);
  assert.equal(runBridgeFactory(store, 'brg-v2', 'bfc-v2'), 'bfc-v2');
  assert.throws(() => runBridgeFactory(store, 'brg-v2', undefined), /has no revision; give its bridge factory/);
  assert.throws(() => runBridgeFactory(store, 'brg-v2', 'BFC_V2'), /lowercase DNS label/);
});
