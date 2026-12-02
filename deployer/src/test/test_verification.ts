import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { readSeedDocument } from '../bridge/parse_bridge_seed.js';
import {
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
    const seed = readSeedDocument('v6-staging', 'brg-vtst-v6b', 'bfc-v6b').deployment;
    assert.ok('verification' in seed);
    const owner = AztecAddress.fromNumberUnsafe(7).toString();
    const predict = (bridgeId: string, seedSha256: string) =>
      predictVerification(built, 'v6-staging', bridgeId, seedSha256, owner, seed.verification);
    const expected = await predict('brg-vtst-v6b', 'a'.repeat(64));
    // Each bridge and each seed of a bridge has its own contracts.
    for (const other of [await predict('brg-vtst-v6c', 'a'.repeat(64)), await predict('brg-vtst-v6b', 'b'.repeat(64))])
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
