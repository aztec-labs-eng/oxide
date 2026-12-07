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
  'depositAuth',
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

test('a bridge seed can name no DepositAuth, or set a deposit limit for each tier outside its deployment', () => {
  const source = exampleDocument(path.join(root, 'environments/deployments/seeds/dev/bridges/example.json'));
  const original = parseSeedDocument(source);
  const limits = (depositLimits: unknown) => ({ ...source, verification: { depositLimits } });
  const limited = parseSeedDocument(limits({ '0': '1000', '1': '2000' }));
  assert.deepEqual(limited.verification, { depositLimits: { '0': '1000', '1': '2000' } });
  // The limits are not deployment inputs, so a bridge can get one after its first run and keep its Portal.
  assert.equal(deploymentSeedSha256(limited), deploymentSeedSha256(original));
  const none = { ...source.deployment, depositAuth: 'none' };
  assert.equal(parseSeedDocument({ ...source, deployment: none }).deployment.depositAuth, 'none');
  // The Portal takes at most 16 parts of the note cap in one authorized deposit.
  const portalLimit = (16n * BigInt(source.deployment.txAmountCap)).toString();
  assert.equal(parseSeedDocument(limits({ '0': portalLimit })).verification?.depositLimits['0'], portalLimit);
  for (const [document, error] of [
    [
      limits({ '0': '1000', '1': (BigInt(portalLimit) + 1n).toString() }),
      /depositLimits.1 is above 16 parts of txAmountCap/,
    ],
    [{ ...source, deployment: { ...source.deployment, depositAuth: 'yes' } }, /depositAuth must be "none" or absent/],
    [{ ...limits({ '0': '1000' }), deployment: none }, /"depositAuth": "none" has no verification/],
    [limits({ '0': '0' }), /depositLimits.0 is out of range/],
    [limits({ '0': (2n ** 128n).toString() }), /depositLimits.0 is out of range/],
    [limits({}), /depositLimits must have a limit/],
    [limits({ '01': '1000' }), /invalid tier 01/],
    [limits({ [(2n ** 32n).toString()]: '1000' }), /invalid tier 4294967296/],
    [{ ...source, verification: { depositLimits: { '0': '1000' }, domain: 'zk.money' } }, /must contain only depositLimits/],
    [
      { ...source, deployment: { ...source.deployment, verification: { depositLimits: { '0': '1000' } } } },
      /bridge seed has fields it must not carry: verification/,
    ],
  ] as const)
    assert.throws(() => parseSeedDocument(document), error, JSON.stringify(document));
});
