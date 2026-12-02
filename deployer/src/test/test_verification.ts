import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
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
