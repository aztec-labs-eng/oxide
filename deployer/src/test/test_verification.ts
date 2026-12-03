import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { recordedVerificationMatches } from '../bridge/bridge_receipt.js';
import { deploymentSeedSha256, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import {
  boundVerification,
  builtVerificationArtifacts,
  countryCodes,
  predictVerification,
  publishVerification,
  verifyPublishedVerification,
} from '../bridge/verification.js';
import { root } from '../lib/commands.js';

test('the excluded countries take the 24-bit form of create_policy', () => {
  // The form of the zkPassport e2e test: North Korea, then zeros.
  assert.deepEqual(countryCodes(['PRK']), [0x50524b, ...Array<number>(15).fill(0)]);
  assert.deepEqual(countryCodes(['PRK', 'RUS']).slice(0, 3), [0x50524b, 0x525553, 0]);
});

test(
  'the L2 contracts that a verified bridge records are the instances at their addresses',
  {
    skip: existsSync(path.join(root, 'dist/l2_verification/artifacts/DepositAuth.json'))
      ? false
      : 'needs dist/l2_verification',
  },
  async () => {
    const built = await builtVerificationArtifacts();
    const seed = readSeedDocument('zkpassport', 'brg-vtst-zkp1', 'bfc-zkp1').deployment;
    assert.ok('verification' in seed);
    const owner = AztecAddress.fromNumberUnsafe(7).toString();
    const predict = (bridgeId: string, seedSha256: string) =>
      predictVerification(built, 'zkpassport', bridgeId, seedSha256, owner, seed.verification);
    const expected = await predict('brg-vtst-zkp1', 'a'.repeat(64));
    // Each bridge and each seed of a bridge has its own contracts.
    for (const other of [await predict('brg-vtst-zkp2', 'a'.repeat(64)), await predict('brg-vtst-zkp1', 'b'.repeat(64))])
      for (const name of ['credentials', 'depositAuth'] as const)
        assert.notEqual(other[name].address, expected[name].address, name);
    assert.notEqual(expected.credentials.address, expected.depositAuth.address);
    // ZkPassportCredentials commits to the domain and the dev mode of the seed.
    const { service } = seed.verification;
    for (const other of [
      { ...service, domain: 'other.zk.money' },
      { ...service, devMode: !service.devMode },
    ]) {
      const contracts = await predictVerification(built, 'zkpassport', 'brg-vtst-zkp1', 'a'.repeat(64), owner, {
        ...seed.verification,
        service: other,
      });
      assert.notEqual(contracts.credentials.address, expected.credentials.address, JSON.stringify(other));
      assert.equal(contracts.depositAuth.address, expected.depositAuth.address);
    }

    const live = new Map<string, unknown>();
    const node = {
      getContract: (address: AztecAddress) => Promise.resolve(live.get(address.toString()) as never),
    };
    assert.equal(await verifyPublishedVerification(node, expected), false, 'not published');
    const instance = async (name: 'credentials' | 'depositAuth', initializationHash: string) => {
      const contract = expected[name];
      const preimage = {
        version: 2 as const,
        salt: Fr.fromString(contract.salt),
        deployer: AztecAddress.ZERO,
        originalContractClassId: Fr.fromString(contract.classId),
        currentContractClassId: Fr.fromString(contract.classId),
        initializationHash: Fr.fromString(initializationHash),
        immutablesHash: Fr.ZERO,
        publicKeys: PublicKeys.default(),
      };
      return { ...preimage, address: await computeContractAddressFromInstance(preimage) };
    };
    for (const name of ['credentials', 'depositAuth'] as const)
      live.set(expected[name].address, await instance(name, expected[name].initializationHash));
    assert.equal(await verifyPublishedVerification(node, expected), true);
    // The recorded instance must give the recorded address: another owner gives another initialization hash.
    await assert.rejects(
      verifyPublishedVerification(node, {
        ...expected,
        depositAuth: { ...expected.depositAuth, initializationHash: Fr.random().toString() },
      }),
      /is not the instance its class, salt and initializer give/,
    );
  },
);

test('a verified bridge with a revision has the L2 contracts and the factory that the run predicts', () => {
  const contract = (digit: string) => ({
    address: `0x${digit.repeat(64)}`,
    classId: `0x${digit.repeat(63)}1`,
    salt: `0x${digit.repeat(63)}2`,
    initializationHash: `0x${digit.repeat(63)}3`,
  });
  const deployment = {
    owner: `0x${'1'.repeat(64)}`,
    credentials: contract('c'),
    depositAuth: contract('d'),
    policyId: 0,
    tier: 0,
    depositLimit: '1000',
  };
  const factory = '0x9999999999999999999999999999999999999999';
  const bridge = {
    portalFactory: factory,
    verification: {
      ...deployment,
      portalFactoryDeployment: {
        blockNumber: '1',
        transactionHash: `0x${'a'.repeat(64)}`,
        blockHash: `0x${'b'.repeat(64)}`,
        codeHash: `0x${'c'.repeat(64)}`,
      },
    },
  };
  const predicted = { ...deployment, portalFactory: { address: factory.toUpperCase().replace('0X', '0x') } };
  assert.ok(recordedVerificationMatches(bridge, predicted));
  assert.ok(recordedVerificationMatches({ portalFactory: factory }, undefined), 'a plain bridge');
  for (const other of [
    { ...predicted, depositAuth: contract('e') },
    { ...predicted, owner: `0x${'2'.repeat(64)}` },
    { ...predicted, portalFactory: { address: `0x${'8'.repeat(40)}` } },
    undefined,
  ])
    assert.equal(recordedVerificationMatches(bridge, other), false, JSON.stringify(other));
  assert.equal(recordedVerificationMatches({ portalFactory: factory }, predicted), false);
});

test(
  'root bindings give a verified bridge only the L2 contracts of its current seed',
  {
    skip: existsSync(path.join(root, 'dist/l2_verification/artifacts/DepositAuth.json'))
      ? false
      : 'needs dist/l2_verification',
  },
  async () => {
    const built = await builtVerificationArtifacts();
    const id = 'brg-vtst-zkp1';
    const document = readSeedDocument('zkpassport', id, 'bfc-zkp1');
    assert.ok('verification' in document.deployment);
    const { verification } = document.deployment;
    const owner = AztecAddress.fromNumberUnsafe(7).toString();
    const contracts = (seed: typeof document) =>
      predictVerification(built, 'zkpassport', id, deploymentSeedSha256(seed), owner, verification);
    const bound = await contracts(document);
    assert.deepEqual(await boundVerification('zkpassport', id, document, bound), bound);
    // Bindings that an earlier seed gave, with another policy, are not the contracts of this seed.
    const earlier = {
      ...document,
      deployment: {
        ...document.deployment,
        verification: { ...verification, policy: { ...verification.policy, excludedCountries: ['IRN'] } },
      },
    };
    await assert.rejects(
      boundVerification('zkpassport', id, document, await contracts(earlier)),
      /differ from the ones its seed gives/,
    );
  },
);

test(
  'the publication of the L2 contracts runs the constructor of an instance that another account published',
  {
    skip: existsSync(path.join(root, 'dist/l2_verification/artifacts/DepositAuth.json'))
      ? false
      : 'needs dist/l2_verification',
  },
  async () => {
    const built = await builtVerificationArtifacts();
    const document = readSeedDocument('zkpassport', 'brg-vtst-zkp1', 'bfc-zkp1');
    assert.ok('verification' in document.deployment);
    const seed = document.deployment.verification;
    const owner = AztecAddress.fromNumberUnsafe(7);
    const expected = await predictVerification(
      built,
      'zkpassport',
      'brg-vtst-zkp1',
      'a'.repeat(64),
      owner.toString(),
      seed,
    );
    const names = ['credentials', 'depositAuth'] as const;
    const nameOf = (address: string) => names.find(name => expected[name].address === address)!;

    // Another account published the ZkPassportCredentials instance and did not run its constructor.
    const published = new Set<string>([expected.credentials.address]);
    const initialized = new Set<string>();
    const state = { excluded: Array<number>(16).fill(0), tierCount: 0, limit: 0n };
    const sent: string[][] = [];
    // A transaction applies all its calls or none. A second publication of an instance fails, and so do a constructor
    // of an instance that is not published and a call to a contract whose constructor has not run.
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
        } else assert.ok(nowInitialized.has(target), `${call.name} on ${nameOf(target)} before its constructor`);
      }
      sent.push(payload.calls.map(call => call.name));
      for (const address of nowPublished) published.add(address);
      for (const address of nowInitialized) initialized.add(address);
      for (const call of payload.calls) {
        if (call.name === 'create_policy') state.excluded = countryCodes(seed.policy.excludedCountries);
        if (call.name === 'add_tier') state.tierCount = 1;
        if (call.name === 'set_limit') state.limit = BigInt(expected.depositLimit);
      }
      return Promise.resolve({ receipt: { txHash: Fr.random() } });
    };
    const results: Record<string, () => Fr[]> = {
      get_excluded_nationalities: () => state.excluded.map(code => new Fr(code)),
      get_tier_count: () => [new Fr(state.tierCount)],
      get_tier: () => [Fr.fromString(expected.credentials.address), new Fr(0)],
      get_limit: () => [new Fr(state.limit)],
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
      executeUtility: (call: { name: string }) =>
        Promise.resolve({ result: results[call.name]!(), offchainEffects: [] }),
    };
    const instances = new Map<string, unknown>();
    for (const name of names) {
      const contract = expected[name];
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
      instances.set(contract.address, { ...preimage, address: await computeContractAddressFromInstance(preimage) });
    }
    const node = {
      getContract: (address: AztecAddress) =>
        Promise.resolve(published.has(address.toString()) ? instances.get(address.toString()) : undefined),
    };

    const result = await publishVerification({
      node: node as never,
      wallet: wallet as never,
      from: owner,
      fee: undefined,
      built,
      expected,
      seed,
      portal: `0x${'5'.repeat(40)}`,
    });
    assert.deepEqual(sent, [
      ['constructor', 'create_policy'],
      ['publish_for_public_execution', 'constructor', 'add_tier', 'set_limit'],
    ]);
    assert.equal(result.txHashes.length, 2);
  },
);
