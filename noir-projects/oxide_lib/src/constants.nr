//! Single source of truth for constants shared across Noir, TypeScript, and Solidity.
//!
//! `yarn-project/oxide-lib/scripts/gen_constants.mjs` parses this file and regenerates
//! `yarn-project/oxide-lib/src/oxide_constants.gen.ts` and `l1-contracts/src/generated/OxideConstants.gen.sol`.
//! Edit values here only; never hand-edit the generated files.

use aztec::hash::compute_secret_hash;
use aztec::protocol::hash::sha256_to_field;

// Domain separators for the per-flow refund authorization signatures (poseidon2 separators).
pub global DOM_SEP__UNPROCESSED_DEPOSIT_AUTH: u32 = 0xF40C5D55;
pub global DOM_SEP__FROZEN_NOTES_AUTH: u32 = 0xF0E1AC72;
pub global DOM_SEP__FROZEN_DEPOSIT_AUTH: u32 = 0xF302E55A;

// Domain bytes prepended to TEE-signed preimages so a signature for one operation cannot be replayed as another.
pub global TEE_SIG_DOMAIN_NOTE: u8 = 0;
pub global TEE_SIG_DOMAIN_WITHDRAWAL: u8 = 1;
pub global TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED: u8 = 2;
pub global TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND: u8 = 3;
pub global TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND: u8 = 4;
pub global TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND: u8 = 5;

// Offchain effect tags, one per balance-invariant term.
pub global NULLIFICATION_EFFECT_TYPE: u8 = 1;
pub global INSERTION_EFFECT_TYPE: u8 = 2;
pub global WITHDRAWAL_EFFECT_TYPE: u8 = 3;
pub global CLAIM_EFFECT_TYPE: u8 = 4;

// Storage slots in `oxide_token_contract::Storage`; must match the `#[storage]` macro layout.
pub global BALANCES_STORAGE_SLOT: Field = 3;
pub global APPROVED_SIGNERS_STORAGE_SLOT: Field = 4;

// TODO(GK-759): Restore nullifier unlinkability.
// Oxide L1 -> L2 messages use a constant zero secret because we don't use standard message derivation (in oxide's case
// message is owned by "recipient" and not by "secret")
pub global PORTAL_CONSTANT_SECRET: Field = 0;
pub global PORTAL_CONSTANT_SECRET_HASH: Field = compute_secret_hash([PORTAL_CONSTANT_SECRET]);

// Per-tx deposit/transfer/withdraw cap in token base units.
pub global TX_AMOUNT_CAP: u128 = 2_500_000_000_000_000_000_000; // 2500 * 1e18

// Gas the deposit subsidy prices per sweep: the CHEAPEST achievable sweep (already-deployed SIPA, warm steady-state
// slots, batched so the 21k intrinsic tx gas amortizes away). `SubsidyManager`'s contract docs explain why the
// cheapest case is the reference.
//
// e2e_deposit_relayer_submission measures a real warm re-sweep on anvil (gasUsed - 21k) and fails if it drifts outside
// a 5% band above this value. Update this vallue accordingly if the gas cost changes.
pub global CHEAPEST_SIPA_SWEEP_GAS: u32 = 155_000;

// Frozen-notes refund sizing and the verifier public-input counts the L1 portal rebuilds.
pub global MAX_FROZEN_NOTES_PER_REFUND: u32 = 10;
pub global FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT: u32 = MAX_FROZEN_NOTES_PER_REFUND + 8;
pub global FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT: u32 = 8;
pub global UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT: u32 = 10;

// DA component tags: sha256-to-field of stable labels identifying each private-log payload.
pub global TEE_NOTES_DA_TAG: Field = sha256_to_field("oxideTeeNotes".as_bytes());
pub global TEE_REQUIRED_NULLIFIERS_DA_TAG: Field =
    sha256_to_field("oxideTeeRequiredNullifiers".as_bytes());
pub global TEE_METADATA_DA_TAG: Field = sha256_to_field("oxideTeeMetadata".as_bytes());
pub global TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG: Field =
    sha256_to_field("oxideTeeWithdrawalMessageHashes".as_bytes());
pub global WITHDRAWAL_PUBLISHING_TAG: Field = sha256_to_field("withdrawalPublishing".as_bytes());
pub global SIPA_BROADCAST_TAG: Field = sha256_to_field("sipaBroadcast".as_bytes());

// Recipient hash domain. `DOMAIN_MAGIC` spells "OXIDE_BRIDGE_V1\0".
pub global DOMAIN_MAGIC: [u8; 16] = [
    0x4f, 0x58, 0x49, 0x44, 0x45, 0x5f, 0x42, 0x52, 0x49, 0x44, 0x47, 0x45, 0x5f, 0x56, 0x31, 0x00,
];
pub global DOM_SEP__STEALTH_K: Field = sha256_to_field("OXIDE_STEALTH_RESOLUTION".as_bytes());
/// `MAX_NONCE` is the upper bound on nonces per (resolver, recipient, day).
pub global MAX_NONCE: u32 = 1_000_000;

// secp256k1 curve parameters, each split big-endian into two u128 limbs.
// n (order) = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFE BAAEDCE6AF48A03BBFD25E8CD0364141
pub global N_HI: u128 = 0xfffffffffffffffffffffffffffffffe;
pub global N_LO: u128 = 0xbaaedce6af48a03bbfd25e8cd0364141;
// p (base field prime) = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF FFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
pub global P_HI: u128 = 0xffffffffffffffffffffffffffffffff;
pub global P_LO: u128 = 0xfffffffffffffffffffffffefffffc2f;

// L1 operation broadcast (SIPABroadcaster). The enqueued `l1_operation_event()` calldata is
// [fn selector, metadata (target, payout_token, l1_calldata_bytes_len), l1_calldata]. Tier field
// counts are ceil(bytes / 31); the 128k tier covers an Ethereum tx's maximum calldata.
pub global L1_OPERATION_METADATA_FIELDS: u32 = 3;
pub global L1_OPERATION_CALLDATA_FIELDS_16K: u32 = 529;
pub global L1_OPERATION_CALLDATA_FIELDS_32K: u32 = 1058;
pub global L1_OPERATION_CALLDATA_FIELDS_64K: u32 = 2115;
pub global L1_OPERATION_CALLDATA_FIELDS_128K: u32 = 4229;
