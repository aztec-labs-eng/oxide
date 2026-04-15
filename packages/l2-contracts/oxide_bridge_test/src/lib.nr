use aztec::hash::compute_secret_hash;

use oxide_bridge_contract::content_hash::CONSTANT_SECRET;

// Pins L1 <-> L2 secret parity. If Portal.sol's CONSTANT_SECRET_HASH ever drifts
// from what aztec-nr derives for `secret = 0`, this fires and both sides must be
// updated together rather than silently orphaning messages.
//
// The byte-for-byte parity of `compute_stealth_recipient_hash` and
// `get_claim_content_hash` between Noir and the TS mirror is exercised by the
// cross-chain e2e test (`test/e2e/claim.test.ts`) - a drift there surfaces as a
// failed claim rather than as a unit assertion here.
#[test]
unconstrained fn constant_secret_matches_portal() {
    let expected: Field =
        0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;
    assert_eq(compute_secret_hash(CONSTANT_SECRET), expected);
}
