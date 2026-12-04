import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  deploymentSeedBytes,
  deploymentSeedSha256,
  parseSeedDocument,
  parseSeedFile,
  readSeedDocument,
  isVerifiedSeed,
  plainSeed,
  readSeedFile,
  withBridgeFactory,
} from '../bridge/parse_bridge_seed.js';
import { runBridgeFactory } from '../bridge/prepare_bridge_inputs.js';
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
    policies: { ...source.policies, pricing: { ...source.policies.pricing, maxSubsidyPerRefund: '1' } },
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
});

// The fields of a published seed before the split, in their order. The gadget fields come after the Portal caps.
const publishedFields = [
  'underlyingAddress',
  'underlyingCodeHash',
  'bridgeFactory',
  'rollupVersion',
  'txAmountCap',
  'rate',
  'globalLimit',
  'verification',
  'withdrawalSubsidyEnabled',
  'withdrawalPriceFeedAddress',
  'withdrawalPriceFeedCodeHash',
  'withdrawalFee',
];

test('every checked-in bridge seed parses and publishes the bytes it published before the split', () => {
  const seeds = path.join(root, 'environments/deployments/seeds');
  const files = readdirSync(seeds).flatMap(environment => {
    const directory = path.join(seeds, environment, 'bridges');
    try {
      return readdirSync(directory).map(file => path.join(directory, file));
    } catch {
      return [];
    }
  });
  assert.ok(files.length > 0, 'found no bridge seed');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    // A template seed has values to review, and no run deploys it.
    if (text.includes('"PENDING_')) continue;
    const source = JSON.parse(text);
    const document = withBridgeFactory(parseSeedFile(source), 'bfc-v1');
    const deployment = { ...source.deployment, bridgeFactory: 'bfc-v1' };
    const before = Object.fromEntries(publishedFields.filter(field => field in deployment).map(field => [field, deployment[field]]));
    assert.equal(deploymentSeedBytes(document).toString(), `${JSON.stringify(before, null, 2)}\n`, file);
  }
});

test('a bridge seed needs no gadget field and no policy, and it has no other section', () => {
  const source = exampleDocument(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'));
  const {
    withdrawalSubsidyEnabled: _enabled,
    withdrawalPriceFeedAddress: _feed,
    withdrawalPriceFeedCodeHash: _feedCode,
    withdrawalFee: _fee,
    ...bridge
  } = source.deployment;
  const document = parseSeedDocument({ deployment: bridge, token: source.token });
  assert.deepEqual(Object.keys(document.deployment), publishedFields.slice(0, 7));
  assert.deepEqual(Object.keys(document), ['deployment', 'token']);
  // A seed from before Oxide dropped the ProverSubsidy keeps its policies, which Oxide does not read.
  assert.deepEqual(
    parseSeedDocument({ deployment: bridge, policies: { pricing: { subsidyPerProverClaim: '7' } }, token: source.token }),
    document,
  );
  assert.throws(() => parseSeedDocument({ deployment: bridge, policies: {} }), /must contain deployment and token/);
  // zk.money keeps the ClaimFPC of a bridge in its own seed, so a ClaimFPC section is as invalid as any other.
  const claimFpc = { classId: `0x${'5'.repeat(64)}`, salt: `0x${'6'.repeat(64)}`, passwordHash: `0x${'7'.repeat(64)}` };
  for (const section of [{ relayer: {} }, { claimFpc }]) {
    assert.throws(
      () => parseSeedDocument({ ...source, ...section }),
      /must contain deployment and token, and can contain policies/,
    );
  }
  // A gadget field that a seed has keeps the form it had before the split.
  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...source.deployment, withdrawalPriceFeedAddress: null } }),
    /invalid withdrawalPriceFeedAddress/,
  );
  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...source.deployment, withdrawalSubsidyEnabled: 'yes' } }),
    /invalid withdrawalSubsidyEnabled/,
  );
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

test('a bridge seed carries no withdrawal executor of its own', () => {
  const source = exampleDocument(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'));
  assert.throws(
    () => parseSeedDocument({ ...source, deployment: { ...source.deployment, withdrawalExecutor: { kind: 'sky' } } }),
    /bridge seed has fields it must not carry: withdrawalExecutor/,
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

test('a verified bridge seed has the L2 verification in place of the Portal limits', () => {
  const source = JSON.parse(
    readFileSync(path.join(root, 'environments/deployments/seeds/zkpassport/bridges/brg-vtst.json'), 'utf8'),
  );
  const parse = (deployment: Record<string, unknown>) =>
    parseSeedDocument({ ...source, deployment: { ...deployment, bridgeFactory: 'bfc-v1' } });
  const verified = parse(source.deployment).deployment;
  assert.ok(isVerifiedSeed(verified));
  assert.throws(() => plainSeed(verified), /is a verified bridge/);
  const { verification } = source.deployment;
  const policy = (change: Record<string, unknown>) => ({
    ...source.deployment,
    verification: { ...verification, policy: { ...verification.policy, ...change } },
  });
  const service = (change: Record<string, unknown>) => ({
    ...source.deployment,
    verification: { ...verification, service: { ...verification.service, ...change } },
  });
  for (const [deployment, error] of [
    [{ ...source.deployment, rate: '1', globalLimit: '1' }, /must not carry: rate, globalLimit/],
    [{ ...source.deployment, withdrawalFee: '1' }, /must not carry: withdrawalFee/],
    [policy({ excludedCountries: [] }), /excludedCountries must be 1 to 16/],
    [policy({ excludedCountries: ['RUS', 'PRK'] }), /excludedCountries must be 1 to 16/],
    [policy({ excludedCountries: ['prk'] }), /excludedCountries must be 1 to 16/],
    [
      policy({ excludedCountries: Array.from({ length: 17 }, (_, i) => `A${String.fromCharCode(65 + i)}A`) }),
      /1 to 16/,
    ],
    [policy({ duration: '0' }), /duration is out of range/],
    [policy({ bindingPeriod: (2n ** 64n).toString() }), /bindingPeriod is out of range/],
    [policy({ enforceUniqueness: 'true' }), /invalid verification.policy.enforceUniqueness/],
    [policy({ extra: '1' }), /verification.policy must contain/],
    [service({ domain: 'https://zk.money' }), /invalid verification.service.domain/],
    [service({ devMode: 'false' }), /invalid verification.service.devMode/],
    [{ ...source.deployment, verification: { ...verification, depositLimit: '0' } }, /depositLimit is out of range/],
    [
      { ...source.deployment, verification: { policy: verification.policy } },
      /must contain service, policy, depositLimit/,
    ],
  ] as const)
    assert.throws(() => parse(deployment), error, JSON.stringify(deployment));
  // A binding period of 0 never ends.
  const unbound = parse(policy({ bindingPeriod: '0' })).deployment;
  assert.ok(isVerifiedSeed(unbound) && unbound.verification.policy.bindingPeriod === '0');
});
