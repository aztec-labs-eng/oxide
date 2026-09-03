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

pub global DOM_SEP__DEPOSIT_MESSAGE_NULLIFIER: u32 = 0xD3B0511F;

// Domain bytes prepended to TEE-signed preimages so a signature for one operation cannot be replayed as another.
pub global TEE_SIG_DOMAIN_NOTE: u8 = 0;
pub global TEE_SIG_DOMAIN_WITHDRAWAL: u8 = 1;
pub global TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED: u8 = 2;
pub global TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND: u8 = 3;
pub global TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND: u8 = 4;
pub global TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND: u8 = 5;

// Identifier used to name space accounting effects between all the effects emitted via `emit_offchain_effect`
pub global ACCOUNTING_EFFECT_IDENTIFIER: Field = sha256_to_field("OXIDE_TOKEN::ACCOUNTING_EFFECT".as_bytes());
// Accounting effect tags, one per balance-invariant term. Second field of each effect, after the identifier.
pub global NULLIFICATION_EFFECT_TYPE: u8 = 1;
pub global INSERTION_EFFECT_TYPE: u8 = 2;
pub global WITHDRAWAL_EFFECT_TYPE: u8 = 3;
pub global DEPOSIT_EFFECT_TYPE: u8 = 4;

// Storage slots in `oxide_token_contract::Storage`; must match the `#[storage]` macro layout.
pub global BALANCES_STORAGE_SLOT: Field = 3;
pub global APPROVED_SIGNERS_STORAGE_SLOT: Field = 4;

// Signer-registration L1 -> L2 messages use a constant zero secret: registration is public, so there is nothing to
// hide.
pub global PORTAL_CONSTANT_SECRET: Field = 0;
pub global PORTAL_CONSTANT_SECRET_HASH: Field = compute_secret_hash([PORTAL_CONSTANT_SECRET]);

// Per-tx deposit/transfer/withdraw cap in token base units. The client-facing deposit limit is 2500 USD; this enforced
// cap sits above it because mainnet USDC/USDT deposits are swapped into DAI by the Pool and capped on the swap OUTPUT,
// which exceeds the sent USD amount whenever DAI trades below 1 USDC. The value is deliberately non-round: it is an
// internal ceiling, not a product limit, so it must never be surfaced as the UI deposit cap.
pub global TX_AMOUNT_CAP: u128 = 2_583_000_000_000_000_000_000; // 2583 * 1e18

// Gas the deposit subsidy prices per sweep: the CHEAPEST achievable sweep (already-deployed SIPA, warm steady-state
// slots, batched so the 21k intrinsic tx gas amortizes away). `SubsidyManager`'s contract docs explain why the
// cheapest case is the reference.
//
// e2e_deposit_relayer_submission measures a real warm re-sweep on anvil (gasUsed - 21k) and fails if it drifts outside
// a 6% band above this value. Update this value accordingly if the gas cost changes.
pub global CHEAPEST_SIPA_SWEEP_GAS: u32 = 174_000;

// Frozen-notes refund sizing and the verifier public-input counts the L1 portal rebuilds.
pub global MAX_FROZEN_NOTES_PER_REFUND: u32 = 10;
pub global FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT: u32 = MAX_FROZEN_NOTES_PER_REFUND + 8;
pub global FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT: u32 = 8;
pub global UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT: u32 = 10;

// DA component tags: sha256-to-field of stable labels identifying each private-log payload.
pub global TEE_NOTES_DA_TAG: Field = sha256_to_field("oxideTeeNotes".as_bytes());
pub global TEE_REQUIRED_NULLIFIERS_DA_TAG: Field = sha256_to_field("oxideTeeRequiredNullifiers".as_bytes());
pub global TEE_METADATA_DA_TAG: Field = sha256_to_field("oxideTeeMetadata".as_bytes());
pub global TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG: Field = sha256_to_field("oxideTeeWithdrawalMessageHashes".as_bytes());
pub global WITHDRAWAL_PUBLISHING_TAG: Field = sha256_to_field("withdrawalPublishing".as_bytes());
pub global DOM_SEP__STEALTH_K: Field = sha256_to_field("OXIDE_STEALTH_RESOLUTION".as_bytes());
/// `MAX_NONCE` is the upper bound on nonces per (resolver, recipient, day).
pub global MAX_NONCE: u32 = 1_000_000;

// secp256k1 curve parameters, each split big-endian into two u128 limbs.
// n (order) = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFE BAAEDCE6AF48A03BBFD25E8CD0364141
pub global K1_N_HI: u128 = 0xfffffffffffffffffffffffffffffffe;
pub global K1_N_LO: u128 = 0xbaaedce6af48a03bbfd25e8cd0364141;
// p (base field prime) = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF FFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
pub global K1_P_HI: u128 = 0xffffffffffffffffffffffffffffffff;
pub global K1_P_LO: u128 = 0xfffffffffffffffffffffffefffffc2f;

// L1 operation broadcast (SIPABroadcaster). The enqueued `l1_operation_event()` calldata is
// [fn selector, metadata (target, payout_token, l1_calldata_bytes_len), l1_calldata]. Tier field
// counts are ceil(bytes / 31); the 128k tier covers an Ethereum tx's maximum calldata.
pub global L1_OPERATION_METADATA_FIELDS: u32 = 3;
pub global L1_OPERATION_CALLDATA_FIELDS_16K: u32 = 529;
pub global L1_OPERATION_CALLDATA_FIELDS_32K: u32 = 1058;
pub global L1_OPERATION_CALLDATA_FIELDS_64K: u32 = 2115;
pub global L1_OPERATION_CALLDATA_FIELDS_128K: u32 = 4229;

// SIPA intent broadcast (SIPABroadcaster). The enqueued `sipa_broadcast_event()` calldata is
// [fn selector, metadata, payload]. The metadata is what the relayer predicts the SIPA address from plus the
// payload byte length: [implementation, recovery_address, deposit_pool, deposit_fee_store, resweepable,
// intent_payload_bytes_len]. The payload is the opaque abi-encoded (intentData, proofs) the relayer sweeps with,
// packed into 31-byte field chunks. A broadcast pays for the array size it declares, not the bytes it carries, so
// the payload comes in tiers and the smallest intents don't pay for the largest.
//
// The deposit intent is `abi.encode(bytes32 recipientCommitment)` with no proofs: a 160-byte payload, 6 fields.
// Registration is a 384-byte intentData (`abi.encode(bytes recordData, uint256 beneficiaryId, bytes32
// recipientCommitment, bytes32 namePortalRecipient)`, recordData being the 224-byte `abi.encode(address owner,
// bytes32 nameHash, AccountMetadataRegistry.UserRecord)`) plus 736 bytes of proofs once the operator signs terms:
// a 1248-byte payload, 41 fields. The large tier's 80 fields (2480 bytes) also covers a registration carrying a
// full ERC-4337 UserOp, which measures 2048 bytes.
//
// The xlarge tier is headroom for an intent codec that grows past anything on the roadmap. Its ceiling is
// MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS (16000), the per-tx budget every enqueued call in a tx shares: at 800
// fields a broadcast spends 807 of it (the payload, the selector and the metadata) and still leaves room for the
// fee-payment calls it is batched with.
pub global SIPA_INTENT_BROADCAST_METADATA_FIELDS: u32 = 6;
pub global SIPA_INTENT_PAYLOAD_FIELDS_SMALL: u32 = 8;
pub global SIPA_INTENT_PAYLOAD_FIELDS_LARGE: u32 = 80;
pub global SIPA_INTENT_PAYLOAD_FIELDS_XLARGE: u32 = 800;
