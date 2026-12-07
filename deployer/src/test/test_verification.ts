import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  type BridgeFactorySeedDocument,
  bridgeFactorySeedSha256,
  readBridgeFactorySeedDocument,
} from '../bridge_factory/parse_bridge_factory_seed.js';
import {
  type VerificationContract,
  type VerificationDeployment,
  boundVerification,
  builtVerificationArtifacts,
  countryCodes,
  predictVerification,
  publishDepositLimit,
  publishVerification,
  verifyPublishedVerification,
} from '../bridge_factory/verification.js';
import { root } from '../lib/commands.js';

const needsArtifacts = {
  skip: existsSync(path.join(root, 'dist/l2_verification/artifacts/DepositAuth.json'))
    ? false
    : 'needs dist/l2_verification',
};
const factoryId = 'bfc-zkp1';
const document = () => readBridgeFactorySeedDocument('zkpassport', factoryId);
const owner = AztecAddress.fromNumberUnsafe(7);
const names = ['credentials', 'depositAuth'] as const;

// The instance that a recorded contract names.
async function instanceOf(contract: VerificationContract) {
  const preimage = {
    version: 2 as const,
    salt: Fr.fromString(contract.salt),
    deployer: AztecAddress.ZERO,
    originalContractClassId: Fr.fromString(contract.classId),
    currentContractClassId: Fr.fromString(contract.classId),
    initializationHash: Fr.fromString(contract.initializationHash),
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
  };
  return { ...preimage, address: await computeContractAddressFromInstance(preimage) };
}

// An Aztec node that has the instances of `published`.
async function nodeWith(expected: VerificationDeployment, published: Set<string>) {
  const instances = new Map<string, unknown>();
  for (const name of names) instances.set(expected[name].address, await instanceOf(expected[name]));
  return {
    getContract: (address: AztecAddress) =>
      Promise.resolve(published.has(address.toString()) ? (instances.get(address.toString()) as never) : undefined),
  };
}

test('the excluded countries take the 24-bit form of create_policy', () => {
  // The form of the zkPassport e2e test: North Korea, then zeros.
  assert.deepEqual(countryCodes(['PRK']), [0x50524b, ...Array<number>(15).fill(0)]);
  assert.deepEqual(countryCodes(['PRK', 'RUS']).slice(0, 3), [0x50524b, 0x525553, 0]);
});

test('the L2 contracts of a bridge factory are the instances that its ID and seed give', needsArtifacts, async () => {
  const built = await builtVerificationArtifacts();
  const factory = document();
  const seed = factory.deployment.verification!;
  const withSeed = (verification: typeof seed): BridgeFactorySeedDocument => ({
    deployment: { ...factory.deployment, verification },
  });
  const predict = (id: string, value: BridgeFactorySeedDocument, salted = factory) =>
    predictVerification(
      built,
      'zkpassport',
      id,
      bridgeFactorySeedSha256(salted),
      owner.toString(),
      value.deployment.verification!,
    );
  const expected = await predict(factoryId, factory);
  assert.notEqual(expected.credentials.address, expected.depositAuth.address);
  // Each bridge factory has its own contracts, and so does each seed of a bridge factory, also one with another domain.
  const otherDomain = withSeed({ ...seed, service: { ...seed.service, domain: 'other.zk.money' } });
  for (const other of [await predict('bfc-zkp2', factory), await predict(factoryId, otherDomain, otherDomain)])
    for (const name of names) assert.notEqual(other[name].address, expected[name].address, name);
  // At one salt, ZkPassportCredentials commits to the domain and the dev mode, and DepositAuth does not.
  for (const service of [
    { ...seed.service, domain: 'other.zk.money' },
    { ...seed.service, devMode: !seed.service.devMode },
  ]) {
    const contracts = await predict(factoryId, withSeed({ ...seed, service }));
    assert.notEqual(contracts.credentials.address, expected.credentials.address, JSON.stringify(service));
    assert.equal(contracts.depositAuth.address, expected.depositAuth.address);
  }

  // The bindings must give the contracts of the current seed, and none to a bridge factory without them.
  assert.deepEqual(await boundVerification('zkpassport', factoryId, factory, expected), expected);
  const earlier = withSeed({ ...seed, policy: { ...seed.policy, excludedCountries: ['IRN'] } });
  for (const [seedDocument, bound, error] of [
    [factory, await predict(factoryId, earlier, earlier), /differ from the ones its seed gives/],
    [{ deployment: { rollupVersion: factory.deployment.rollupVersion } }, expected, /which has none/],
  ] as const)
    await assert.rejects(boundVerification('zkpassport', factoryId, seedDocument, bound), error);

  const published = new Set<string>();
  const node = await nodeWith(expected, published);
  assert.equal(await verifyPublishedVerification(node, expected), false, 'not published');
  for (const name of names) published.add(expected[name].address);
  assert.equal(await verifyPublishedVerification(node, expected), true);
  // The recorded instance must give the recorded address: another owner gives another initialization hash.
  await assert.rejects(
    verifyPublishedVerification(node, {
      ...expected,
      depositAuth: { ...expected.depositAuth, initializationHash: Fr.random().toString() },
    }),
    /is not the instance its class, salt and initializer give/,
  );
});

// A wallet whose transactions apply all their calls or none. A second publication of an instance fails, and so do a
// constructor of an instance that is not published and a call to a contract whose constructor has not run. `state`
// holds what the utility functions read, and the limit at the proposed and the checkpointed tip.
function mockWallet(expected: VerificationDeployment, published: Set<string>) {
  const initialized = new Set<string>();
  const state = { excluded: Array<number>(16).fill(0), tierCount: 0, limit: { proposed: 0n, checkpointed: 0n } };
  const sent: string[][] = [];
  const nameOf = (address: string) => names.find(name => expected[name].address === address)!;
  const sendTx = (payload: { calls: { name: string; to: AztecAddress; args: Fr[] }[] }) => {
    const nowPublished = new Set(published);
    const nowInitialized = new Set(initialized);
    for (const call of payload.calls) {
      const target = call.to.toString();
      if (call.name === 'publish_for_public_execution') {
        const name = names.find(name => expected[name].salt === call.args[0]!.toString())!;
        assert.ok(!nowPublished.has(expected[name].address), `${name} is published already`);
        nowPublished.add(expected[name].address);
      } else if (call.name === 'constructor') {
        assert.ok(nowPublished.has(target) && !nowInitialized.has(target), `constructor of ${nameOf(target)}`);
        nowInitialized.add(target);
      } else if (call.name !== 'set_limit')
        assert.ok(nowInitialized.has(target), `${call.name} on ${nameOf(target)} before its constructor`);
    }
    sent.push(payload.calls.map(call => call.name));
    for (const address of nowPublished) published.add(address);
    for (const address of nowInitialized) initialized.add(address);
    for (const call of payload.calls) {
      if (call.name === 'create_policy') state.excluded = call.args.slice(-16).map(code => Number(code.toBigInt()));
      if (call.name === 'add_tier') state.tierCount = 1;
      // The step waits until the transaction is checkpointed.
      if (call.name === 'set_limit') {
        const limit = call.args[2]!.toBigInt();
        state.limit = { proposed: limit, checkpointed: limit };
      }
    }
    return Promise.resolve({ receipt: { txHash: Fr.random() } });
  };
  const results: Record<string, () => Fr[]> = {
    get_excluded_nationalities: () => state.excluded.map(code => new Fr(code)),
    get_tier_count: () => [new Fr(state.tierCount)],
    get_tier: () => [Fr.fromString(expected.credentials.address), new Fr(0)],
  };
  const wallet = {
    registerContract: () => Promise.resolve(),
    getContractClassMetadata: () => Promise.resolve({ isContractClassPubliclyRegistered: true }),
    getContractMetadata: (address: AztecAddress) =>
      Promise.resolve({
        isContractPublished: published.has(address.toString()),
        initializationStatus: initialized.has(address.toString())
          ? ContractInitializationStatus.INITIALIZED
          : ContractInitializationStatus.UNINITIALIZED,
      }),
    sendTx,
    executeUtility: (call: { name: string }) => Promise.resolve({ result: results[call.name]!(), offchainEffects: [] }),
  };
  // An Aztec node that reads the limit at each tip.
  const node = {
    getPublicStorageAt: (tag: unknown) => {
      if (tag !== 'proposed' && tag !== 'checkpointed') assert.fail(`the limit is read at ${String(tag)}`);
      return Promise.resolve(new Fr(state.limit[tag]));
    },
  };
  return { wallet: wallet as never, node, state, sent };
}

test(
  'the L2 contracts of a new bridge factory get their policy and tier, and a recorded one sends nothing',
  needsArtifacts,
  async () => {
    const built = await builtVerificationArtifacts();
    const seed = document().deployment.verification!;
    const expected = await predictVerification(built, 'zkpassport', factoryId, 'a'.repeat(64), owner.toString(), seed);
    // Another account published the ZkPassportCredentials instance and did not run its constructor.
    const published = new Set<string>([expected.credentials.address]);
    const { wallet, sent } = mockWallet(expected, published);
    const request = {
      node: await nodeWith(expected, published),
      wallet,
      from: owner,
      fee: undefined,
      built,
      expected,
      seed,
    };
    await publishVerification({ ...request, recorded: true }).then(
      () => assert.fail('a recorded bridge factory whose contracts are not published'),
      error => assert.match(String(error), /deploys no L2 contract for a bridge factory that has a revision/),
    );
    const result = await publishVerification({ ...request, recorded: false });
    assert.deepEqual(sent, [
      ['constructor', 'create_policy'],
      ['publish_for_public_execution', 'constructor', 'add_tier'],
    ]);
    assert.equal(result.txHashes.length, 2);
    for (const recorded of [false, true]) {
      const again = await publishVerification({ ...request, recorded });
      assert.deepEqual(again.txHashes, [], `a rerun of a factory ${recorded ? 'with' : 'without'} a revision`);
    }
    assert.equal(sent.length, 2);
  },
);

test(
  'the limit step sets a deposit limit once, for a recorded bridge as for a new one, and refuses any other',
  needsArtifacts,
  async () => {
    const built = await builtVerificationArtifacts();
    const seed = document().deployment.verification!;
    const verification = await predictVerification(
      built,
      'zkpassport',
      factoryId,
      'a'.repeat(64),
      owner.toString(),
      seed,
    );
    const portal = `0x${'5'.repeat(40)}`;
    // The limit at the Portal on the L2 at the proposed and the checkpointed tip, the limit of the seed, whether the
    // Portal names the DepositAuth, and what the step sends and gives, or the error that refuses it.
    for (const [chain, limit, named, outcome] of [
      [[0n, 0n], '1000', true, { sent: [['set_limit']], result: '1000' }],
      [[1000n, 1000n], '1000', true, { sent: [], result: '1000' }],
      // An earlier run sent the limit, and it is not checkpointed yet.
      [[1000n, 0n], '1000', true, /tier 0 at the Portal of bridge brg-dai-zkp1 is not checkpointed/],
      [[0n, 0n], undefined, true, { sent: [], result: undefined }],
      [[7n, 7n], '1000', true, /has the limit 7 at the Portal of bridge brg-dai-zkp1, and its seed has 1000/],
      [
        [1000n, 1000n],
        undefined,
        true,
        /has the limit 1000 at the Portal of bridge brg-dai-zkp1, and its seed has none/,
      ],
      [[0n, 0n], undefined, false, { sent: [], result: undefined }],
      [[0n, 0n], '1000', false, /bridge brg-dai-zkp1 has a deposit limit, and its Portal names no DepositAuth/],
    ] as const) {
      const { wallet, node, state, sent } = mockWallet(verification, new Set());
      state.limit = { proposed: chain[0], checkpointed: chain[1] };
      const step = publishDepositLimit({
        bridgeId: 'brg-dai-zkp1',
        portal,
        limit,
        depositAuth: named ? { wallet, node, from: owner, fee: undefined, built, verification } : undefined,
      });
      const row = `${chain.join('/')} ${limit} ${named}`;
      if (outcome instanceof RegExp) await assert.rejects(step, outcome, row);
      else {
        assert.equal(await step, outcome.result, row);
        assert.deepEqual(sent, outcome.sent, row);
      }
    }
  },
);
