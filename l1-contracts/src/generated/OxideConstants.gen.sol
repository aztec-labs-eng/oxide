// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

// GENERATED from noir-projects/oxide_lib/src/constants.nr by yarn-project/oxide-lib-tee/scripts/gen_constants.mjs.
// Do not edit by hand. Only the constants the Solidity sources reference are mirrored here.
library OxideConstants {
  uint8 internal constant TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED = 2;
  uint8 internal constant TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND = 3;
  uint8 internal constant TEE_SIG_DOMAIN_FROZEN_DEPOSITS_REFUND = 4;
  uint8 internal constant TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND = 5;
  bytes32 internal constant PORTAL_CONSTANT_SECRET_HASH = bytes32(0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250);
  uint8 internal constant ENCLAVE_KEY_ROLE_L1_SIGNING = 1;
  uint8 internal constant ENCLAVE_KEY_ROLE_NOTE_SIGNING = 2;
  uint8 internal constant ENCLAVE_KEY_ROLE_ENCRYPTION = 3;
  uint8 internal constant ENCLAVE_KEY_ROLE_COUNT = 3;
  uint8 internal constant ENCLAVE_KEY_ALG_SECP256K1_ECDSA = 1;
  uint8 internal constant ENCLAVE_KEY_ALG_HPKE_MLKEM1024_P384_SHA384_AES256GCM = 4;
  uint8 internal constant ENCLAVE_KEY_ALG_ECDSA_P384_SHA384 = 5;
  uint32 internal constant MAX_FROZEN_NOTES_PER_REFUND = 20;
  uint32 internal constant FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT = 28;
  uint32 internal constant MAX_FROZEN_DEPOSITS_PER_REFUND = 5;
  uint32 internal constant FROZEN_DEPOSITS_REFUND_PUBLIC_INPUT_COUNT = 12;
  uint32 internal constant UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT = 10;
}
