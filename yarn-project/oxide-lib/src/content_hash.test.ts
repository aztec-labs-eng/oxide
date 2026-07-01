// Cross-implementation parity test for the portal content hashes. Computes each hash on the TS
// side and pins the expected value into `asserted_token_lib/src/content_hash.nr`'s `#[test]` body.
// The Noir test asserts the same input → same output, so the two implementations drift only when
// this test is re-run with `OXIDE_GENERATE_TEST_DATA=1`.
//
// Regenerate after touching either implementation:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test content_hash
//
// Then `cd noir-projects/asserted_token_lib && aztec-nargo test` to verify the Noir side matches.
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';

import { computeRecipientHash, getClaimContentHash, getWithdrawContentHash } from './content_hash.js';
import { updateInlineTestData } from './testing/files.js';

const NOIR_TEST_FILE = 'noir-projects/asserted_token_lib/src/content_hash.nr';

// Arbitrary-but-fixed fixtures. Must match the `let fixture_*` values in the Noir #[test].
const FIXTURE_MESSAGE_SECRET = Fr.fromHexString('0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff');
const FIXTURE_L2_RECIPIENT = AztecAddress.fromField(
  Fr.fromHexString('0x0ead00000000000000000000000000000000000000000000000000000000bee0'),
);
const FIXTURE_L1_RECIPIENT = EthAddress.fromString('0xaabbccddeeff00112233445566778899aabbccdd');
const FIXTURE_AMOUNT = 1234567890n;
const FIXTURE_PROCESSOR_TIP = 225588n;
const FIXTURE_PROVER_TIP = 75317531n;
const FIXTURE_RANDOMNESS = Fr.fromHexString('0x2222333344445555666677778888999900001111aaaabbbbccccddddeeeeffff');

describe('content_hash TS ↔ Noir parity', () => {
  it('pins expected hashes for the Noir #[test]', () => {
    const recipientHash = computeRecipientHash(FIXTURE_MESSAGE_SECRET, FIXTURE_L2_RECIPIENT);
    const claim = getClaimContentHash(recipientHash, FIXTURE_AMOUNT);
    const withdraw = getWithdrawContentHash(
      FIXTURE_L1_RECIPIENT,
      FIXTURE_AMOUNT,
      FIXTURE_PROCESSOR_TIP,
      FIXTURE_PROVER_TIP,
      FIXTURE_RANDOMNESS,
    );

    // If any of the hashes change for a valid reason, update the inline snapshot and rerun the test
    // with `OXIDE_GENERATE_TEST_DATA=1` to regenerate the expected values on the noir side.
    expect(recipientHash.toString()).toMatchInlineSnapshot(
      '"0x00338fb3abc488b18b3091a03d1ca239a88f909e53bffa88a59e3cae0509cf16"',
    );
    expect(claim.toString()).toMatchInlineSnapshot(
      '"0x008b31f5bf0957047c627717223328f9a2e3a58ae1aeac006280dfeaac6024c7"',
    );
    expect(withdraw.toString()).toMatchInlineSnapshot(
      `"0x00ac3bc2951310a614dc2a9eb6c37b9ccafb69225a61b09d34207f693d944ec1"`,
    );

    updateInlineTestData(NOIR_TEST_FILE, 'expected_recipient_hash', recipientHash.toString());
    updateInlineTestData(NOIR_TEST_FILE, 'expected_claim_content_hash', claim.toString());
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
});
