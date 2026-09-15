//! Binding of a P-256 passkey to an Aztec account address.
//!
//! A zk.money account has exactly one passkey and commits it in the `immutables_hash` of its address preimage:
//!
//!     address         = H(public_keys, partial_address)
//!     partial_address = H(contract_class_id, H(salt, initialization_hash, deployer, immutables_hash))
//!     immutables_hash = compute_passkey_immutables_hash(passkey)
//!
//! The account does not need to be deployed or initialized for this binding to hold.

use crate::constants::DOM_SEP__PASSKEY_IMMUTABLES;
use aztec::protocol::{
    address::{AztecAddress, PartialAddress},
    contract_class_id::ContractClassId,
    hash::poseidon2_hash_with_separator,
    public_keys::PublicKeys,
};

/// Uncompressed P-256 public key, coordinates as 32 big-endian bytes each. This is the shape
/// `std::ecdsa_secp256r1::verify_signature` consumes.
pub struct PasskeyPublicKey {
    pub x: [u8; 32],
    pub y: [u8; 32],
}

/// The address preimage fields of a contract instance, less the immutables hash that the passkey provides.
pub struct AccountInstancePreimage {
    pub contract_class_id: ContractClassId,
    pub salt: Field,
    pub initialization_hash: Field,
    pub deployer: AztecAddress,
}

fn pack_16_bytes(bytes: [u8; 32], offset: u32) -> Field {
    let mut acc: Field = 0;
    for i in 0..16 {
        acc = acc * 256 + bytes[offset + i] as Field;
    }
    acc
}

/// The `immutables_hash` a passkey account commits in its address preimage.
///
/// Mirrors `compute_key_commitment` in the wallet's alpha account library (see `DOM_SEP__PASSKEY_IMMUTABLES` in
/// `constants.nr`).
pub fn compute_passkey_immutables_hash(passkey: PasskeyPublicKey) -> Field {
    poseidon2_hash_with_separator(
        [
            pack_16_bytes(passkey.x, 0),
            pack_16_bytes(passkey.x, 16),
            pack_16_bytes(passkey.y, 0),
            pack_16_bytes(passkey.y, 16),
        ],
        DOM_SEP__PASSKEY_IMMUTABLES,
    )
}

pub fn compute_passkey_account_address(
    public_keys: PublicKeys,
    instance: AccountInstancePreimage,
    passkey: PasskeyPublicKey,
) -> AztecAddress {
    let partial_address = PartialAddress::compute(
        instance.contract_class_id,
        instance.salt,
        instance.initialization_hash,
        instance.deployer,
        compute_passkey_immutables_hash(passkey),
    );
    AztecAddress::compute(public_keys, partial_address)
}

mod tests {
    use super::{compute_passkey_immutables_hash, PasskeyPublicKey};

    // Pinned vector shared with `yarn-project/oxide-lib/src/passkey.test.ts`. If this test fails, the Noir and the TS
    // implementations of the passkey immutables hash disagree.
    #[test]
    fn immutables_hash_matches_ts() {
        let mut x: [u8; 32] = [0; 32];
        let mut y: [u8; 32] = [0; 32];
        for i in 0..32 {
            x[i] = (i + 1) as u8;
            y[i] = (0xff - i) as u8;
        }
        let hash = compute_passkey_immutables_hash(PasskeyPublicKey { x, y });
        assert_eq(hash, PINNED_IMMUTABLES_HASH);
    }

    global PINNED_IMMUTABLES_HASH: Field = 0x2ec7aa3dafb41e9b61288d8d83d3e22f82b044ac7ad4ad606f1bf7a110e3dc49;
}
