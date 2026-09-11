// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

// GENERATED from noir-projects/oxide_lib/src/constants.nr by yarn-project/oxide-lib/scripts/gen_constants.mjs.
// Do not edit by hand.
library OxideConstants {
  uint32 internal constant DOM_SEP__UNPROCESSED_DEPOSIT_AUTH = 0xf40c5d55;
  uint32 internal constant DOM_SEP__FROZEN_NOTES_AUTH = 0xf0e1ac72;
  uint32 internal constant DOM_SEP__FROZEN_DEPOSIT_AUTH = 0xf302e55a;
  uint32 internal constant DOM_SEP__DEPOSIT_MESSAGE_NULLIFIER = 0xd3b0511f;
  uint8 internal constant TEE_SIG_DOMAIN_NOTE = 0;
  uint8 internal constant TEE_SIG_DOMAIN_WITHDRAWAL = 1;
  uint8 internal constant TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED = 2;
  uint8 internal constant TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND = 3;
  uint8 internal constant TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND = 4;
  uint8 internal constant TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND = 5;
  bytes32 internal constant ACCOUNTING_EFFECT_IDENTIFIER = bytes32(0x001f99bc99e63725adad4bed66c33abfa8d9c6dfe967a5f9cfce5c2ede38bba9);
  uint8 internal constant NULLIFICATION_EFFECT_TYPE = 1;
  uint8 internal constant INSERTION_EFFECT_TYPE = 2;
  uint8 internal constant WITHDRAWAL_EFFECT_TYPE = 3;
  uint8 internal constant DEPOSIT_EFFECT_TYPE = 4;
  uint256 internal constant BALANCES_STORAGE_SLOT = 3;
  uint256 internal constant APPROVED_SIGNERS_STORAGE_SLOT = 4;
  uint256 internal constant PORTAL_CONSTANT_SECRET = 0;
  bytes32 internal constant PORTAL_CONSTANT_SECRET_HASH = bytes32(0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250);
  uint128 internal constant TX_AMOUNT_CAP = 0x8c06536eadf1fc0000;
  uint32 internal constant MAX_FROZEN_NOTES_PER_REFUND = 10;
  uint32 internal constant FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT = 18;
  uint32 internal constant FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT = 8;
  uint32 internal constant UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT = 10;
  bytes32 internal constant TEE_NOTES_DA_TAG = bytes32(0x002da4ca97167f5608c57375964bf40672ce4a4a58c62e4e8461f793a0d5dac8);
  bytes32 internal constant TEE_REQUIRED_NULLIFIERS_DA_TAG = bytes32(0x00667403ca7edbfc2d64ef42f479e5261538d9d0a395d546fd1f6d7f7d1ed6b7);
  bytes32 internal constant TEE_METADATA_DA_TAG = bytes32(0x00453ff5b333f498780c42037544b6a0a4561886207890e10106952b2b868ac9);
  bytes32 internal constant TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG = bytes32(0x00cb3d7f234efeab2a65548e05b7f10c29a4f8896cc19f8699382c673308a059);
  bytes32 internal constant WITHDRAWAL_PUBLISHING_TAG = bytes32(0x0085e74767b01d55b2716ec36164e11a5bda3d9085c63c7058bd61057040517f);
  bytes32 internal constant DOM_SEP__STEALTH_K = bytes32(0x008b6a41145c2309231109ae29649177a76f92d7df34703281d44018b565e9f3);
  uint32 internal constant MAX_NONCE = 1000000;
  uint128 internal constant K1_N_HI = 0xfffffffffffffffffffffffffffffffe;
  uint128 internal constant K1_N_LO = 0xbaaedce6af48a03bbfd25e8cd0364141;
  uint128 internal constant K1_P_HI = 0xffffffffffffffffffffffffffffffff;
  uint128 internal constant K1_P_LO = 0xfffffffffffffffffffffffefffffc2f;
  uint32 internal constant L1_OPERATION_METADATA_FIELDS = 6;
  uint8 internal constant L1_OPERATION_READINESS_IMMEDIATE = 0;
  uint8 internal constant L1_OPERATION_READINESS_BALANCE = 1;
  uint8 internal constant L1_OPERATION_READINESS_BROADCAST_BLOCK_PROVEN = 2;
  uint32 internal constant L1_OPERATION_CALLDATA_FIELDS_2K = 67;
  uint32 internal constant L1_OPERATION_CALLDATA_FIELDS_4K = 133;
  uint32 internal constant L1_OPERATION_CALLDATA_FIELDS_16K = 529;
  uint32 internal constant L1_OPERATION_CALLDATA_FIELDS_32K = 1058;
  uint32 internal constant L1_OPERATION_CALLDATA_FIELDS_64K = 2115;
  uint32 internal constant L1_OPERATION_CALLDATA_FIELDS_128K = 4229;
  uint32 internal constant SIPA_INTENT_BROADCAST_METADATA_FIELDS = 5;
  uint32 internal constant SIPA_INTENT_PAYLOAD_FIELDS_SMALL = 8;
  uint32 internal constant SIPA_INTENT_PAYLOAD_FIELDS_LARGE = 80;
  uint32 internal constant SIPA_INTENT_PAYLOAD_FIELDS_XLARGE = 800;
}
