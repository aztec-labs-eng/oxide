// Cross-implementation parity test for the recipient commitment and the withdraw content hash. Computes each hash on the
// TS side and pins the expected values into the Noir `#[test]` bodies in `oxide_token_lib/src/content_hash.nr`.
// The Noir tests assert the same input → same output, so the implementations drift only when this test is re-run
// with `OXIDE_GENERATE_TEST_DATA=1`.
//
// Regenerate after touching either implementation:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test content_hash
//
// Then `cd noir-projects/oxide_token_lib && aztec-nargo test` to verify the Noir side matches.
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';

import { getUserPayloadHash, getWithdrawAndExecuteContentHash, getWithdrawContentHash } from './content_hash.js';
import { computeRecipientCommitment } from './recipient_commitment.js';
import { updateInlineTestData } from './testing/files.js';

const NOIR_TEST_FILE = 'noir-projects/oxide_token_lib/src/content_hash.nr';

// Arbitrary-but-fixed fixtures. Must match the `let fixture_*` values in the Noir #[test]s.
const FIXTURE_SHARED_SECRET_SALT = Fr.fromHexString(
  '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
);
const FIXTURE_L2_RECIPIENT = AztecAddress.fromFieldUnsafe(
  Fr.fromHexString('0x0ead00000000000000000000000000000000000000000000000000000000bee0'),
);
const FIXTURE_L1_RECIPIENT = EthAddress.fromString('0xaabbccddeeff00112233445566778899aabbccdd');
const FIXTURE_AMOUNT = 1234567890n;
const FIXTURE_PROCESSOR_TIP = 225588n;
const FIXTURE_PROVER_TIP = 75317531n;
const FIXTURE_RANDOMNESS = Fr.fromHexString('0x2222333344445555666677778888999900001111aaaabbbbccccddddeeeeffff');
const FIXTURE_EXECUTOR = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');

describe('content_hash TS ↔ Noir parity', () => {
  it('pins expected hashes for the Noir #[test]', async () => {
    const recipientCommitment = await computeRecipientCommitment(FIXTURE_SHARED_SECRET_SALT, FIXTURE_L2_RECIPIENT);
    const withdraw = getWithdrawContentHash(
      FIXTURE_L1_RECIPIENT,
      FIXTURE_AMOUNT,
      FIXTURE_PROCESSOR_TIP,
      FIXTURE_PROVER_TIP,
      FIXTURE_RANDOMNESS,
    );

    // If any of the hashes change for a valid reason, update the inline snapshot and rerun the test
    // with `OXIDE_GENERATE_TEST_DATA=1` to regenerate the expected values on the noir side.
    expect(recipientCommitment.toString()).toMatchInlineSnapshot(
      `"0x2edfa85ed3d7333e199dbdf8be5c2b4887fc556a9cc1ba5fb19ac8386d4a6ee8"`,
    );
    expect(withdraw.toString()).toMatchInlineSnapshot(
      `"0x00ac3bc2951310a614dc2a9eb6c37b9ccafb69225a61b09d34207f693d944ec1"`,
    );

    updateInlineTestData(NOIR_TEST_FILE, 'expected_recipient_commitment', recipientCommitment.toString());
    updateInlineTestData(NOIR_TEST_FILE, 'expected_withdraw_content_hash', withdraw.toString());
  });

  // The Noir withdraw-content-hash takes `amount: u128`, so any caller-supplied Field outside the
  // u128 range silently truncates on the cast. The TS side has no such bound check — it just packs
  // the full 32-byte big-endian encoding of the bigint into the preimage. This test pins both
  // forms: the Noir #[test] then casts the same Field to u128, recomputes the hash, and asserts
  // (a) it matches the TS hash computed from the pre-truncated bigint, and (b) it does NOT match
  // the TS hash computed from the full over-u128 bigint — making the truncation observable.
  it('diverges from Noir when amount exceeds u128', () => {
    // 2^128 | (full lower-128 bits), so the top bit above u128 is set and the lower 128 bits are
    // the entire u128 range. Truncating to u128 keeps only the lower half.
    const OVER_U128_AMOUNT = 0x1deadbeefcafebabe1234567890abcdefn;
    const TRUNCATED_AMOUNT = OVER_U128_AMOUNT & ((1n << 128n) - 1n);

    const overU128Hash = getWithdrawContentHash(
      FIXTURE_L1_RECIPIENT,
      OVER_U128_AMOUNT,
      FIXTURE_PROCESSOR_TIP,
      FIXTURE_PROVER_TIP,
      FIXTURE_RANDOMNESS,
    );
    const truncatedHash = getWithdrawContentHash(
      FIXTURE_L1_RECIPIENT,
      TRUNCATED_AMOUNT,
      FIXTURE_PROCESSOR_TIP,
      FIXTURE_PROVER_TIP,
      FIXTURE_RANDOMNESS,
    );
    expect(overU128Hash.equals(truncatedHash)).toBe(false);

    expect(overU128Hash.toString()).toMatchInlineSnapshot(
      `"0x00a9ca39e9d740945adad841435c69241a1567d2f165338a16d1e9b7e26b68ed"`,
    );
    expect(truncatedHash.toString()).toMatchInlineSnapshot(
      `"0x002960a2e2dbfe4656475382d14fd1e00cfbc390f67ecf257b7e1a80c7b2ab61"`,
    );

    updateInlineTestData(NOIR_TEST_FILE, 'expected_withdraw_over_u128_hash', overU128Hash.toString());
    updateInlineTestData(NOIR_TEST_FILE, 'expected_withdraw_truncated_hash', truncatedHash.toString());
  });

  it('commits the future executor and user payload hash', () => {
    const userPayload = Buffer.from('deadbeef', 'hex');
    const userPayloadHash = getUserPayloadHash(userPayload);
    const contentHash = getWithdrawAndExecuteContentHash(
      FIXTURE_EXECUTOR,
      userPayloadHash,
      FIXTURE_AMOUNT,
      FIXTURE_PROVER_TIP,
      FIXTURE_RANDOMNESS,
    );

    expect(contentHash.toString()).toMatchInlineSnapshot(
      `"0x0006c73a9188553e055cea40a071468f98b4606f06740bed386d99a7a91ab515"`,
    );
    expect(getUserPayloadHash(Buffer.from('deadbeee', 'hex')).equals(userPayloadHash)).toBe(false);
    expect(
      getWithdrawAndExecuteContentHash(
        FIXTURE_EXECUTOR,
        userPayloadHash,
        FIXTURE_AMOUNT,
        FIXTURE_PROVER_TIP + 1n,
        FIXTURE_RANDOMNESS,
      ).equals(contentHash),
    ).toBe(false);
  });

  it('rejects future withdrawal values outside the L2 u128 range', () => {
    const userPayloadHash = getUserPayloadHash(Buffer.alloc(0));
    const hash = (amount: bigint, proverTip: bigint) =>
      getWithdrawAndExecuteContentHash(FIXTURE_EXECUTOR, userPayloadHash, amount, proverTip, FIXTURE_RANDOMNESS);

    expect(() => hash(-1n, 0n)).toThrow(/amount must fit in u128/);
    expect(() => hash(1n << 128n, 0n)).toThrow(/amount must fit in u128/);
    expect(() => hash(0n, -1n)).toThrow(/proverTip must fit in u128/);
    expect(() => hash(0n, 1n << 128n)).toThrow(/proverTip must fit in u128/);
  });
});
