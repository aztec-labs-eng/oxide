// The deposit authorization has one test vector, in `l1-contracts/test/fixtures/authorization_vector.json`.
// This test computes the content hash and the leaf in TS and requires them to equal the vector.
// `l1-contracts/test/core/AuthorizationLib.t.sol` computes them in Solidity from the same file.
// `ts_parity` in `noir-projects/deposit_auth_contract/src/content_hash.nr` computes the content hash in Noir from the
// same inputs, and this test writes the inputs and the expected content hash into it.
//
// Regenerate the vector and the Noir value after a change to the encoding:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test authorization
//
// Then `./l1-contracts/bootstrap.sh test --match-contract AuthorizationLibTest` to check the Solidity side, and
// `cd noir-projects/deposit_auth_contract && aztec-nargo test ts_parity` to check the Noir side.
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';

import {
  type DepositAuthorization,
  type DepositAuthorizationDomain,
  authorizationContentHash,
  authorizationLeaf,
} from './authorization.js';
import { readTestData, updateInlineTestData, writeTestData } from './testing/files.js';

const VECTOR_FILE = 'l1-contracts/test/fixtures/authorization_vector.json';
const NOIR_TEST_FILE = 'noir-projects/deposit_auth_contract/src/content_hash.nr';

const AUTHORIZATION: DepositAuthorization = {
  depositor: EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233'),
  recipientCommitment: Fr.fromHexString('0x2edfa85ed3d7333e199dbdf8be5c2b4887fc556a9cc1ba5fb19ac8386d4a6ee8'),
  maxAmount: 10332n * 10n ** 18n,
  deadline: 1798761600n,
};
const DOMAIN: DepositAuthorizationDomain = {
  depositAuth: AztecAddress.fromFieldUnsafe(
    Fr.fromHexString('0x0d3a10000000000000000000000000000000000000000000000000000000a07b'),
  ),
  l1Portal: EthAddress.fromString('0x5fbdb2315678afecb367f032d93f642f64180aa3'),
  l1ChainId: 31337n,
  rollupVersion: 1685378643n,
};

describe('deposit authorization', () => {
  it('equals the vector that the Solidity test reads', () => {
    const vector = {
      depositor: AUTHORIZATION.depositor.toString(),
      recipientCommitment: AUTHORIZATION.recipientCommitment.toString(),
      maxAmount: AUTHORIZATION.maxAmount.toString(),
      deadline: AUTHORIZATION.deadline.toString(),
      depositAuth: DOMAIN.depositAuth.toString(),
      portal: DOMAIN.l1Portal.toString(),
      chainId: DOMAIN.l1ChainId.toString(),
      rollupVersion: DOMAIN.rollupVersion.toString(),
      content: authorizationContentHash(AUTHORIZATION).toString(),
      leaf: authorizationLeaf(DOMAIN, AUTHORIZATION).toString(),
    };

    writeTestData(VECTOR_FILE, `${JSON.stringify(vector, null, 2)}\n`);
    updateInlineTestData(NOIR_TEST_FILE, 'fixture_depositor', vector.depositor);
    updateInlineTestData(NOIR_TEST_FILE, 'fixture_recipient_commitment', vector.recipientCommitment);
    updateInlineTestData(NOIR_TEST_FILE, 'fixture_max_amount', vector.maxAmount);
    updateInlineTestData(NOIR_TEST_FILE, 'fixture_deadline', vector.deadline);
    updateInlineTestData(NOIR_TEST_FILE, 'expected_authorization_content_hash', vector.content);

    expect(JSON.parse(readTestData(VECTOR_FILE))).toEqual(vector);
  });

  it.each([
    ['maxAmount', { maxAmount: -1n }, /maxAmount must fit in u128/],
    ['maxAmount', { maxAmount: 1n << 128n }, /maxAmount must fit in u128/],
    ['deadline', { deadline: -1n }, /deadline must fit in u64/],
    ['deadline', { deadline: 1n << 64n }, /deadline must fit in u64/],
  ])('rejects a %s that the L2 contract cannot send', (_name, change, error) => {
    expect(() => authorizationContentHash({ ...AUTHORIZATION, ...change })).toThrow(error);
  });
});
