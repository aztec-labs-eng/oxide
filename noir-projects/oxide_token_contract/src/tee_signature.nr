//! BLS12-381 TEE signatures (min-sig: signature in G1, public key in G2).
//!
//! The note carries the signature as six big-endian 16-byte limbs of the uncompressed G1 point. The TEE metadata
//! carries the public key as twelve big-endian 16-byte limbs of the uncompressed G2 point. See
//! `yarn-project/oxide-lib-tee/src/bls.ts` for the TS side.
//!
//! The check runs only in unconstrained code (`validate_note`), so it costs PXE run time and no circuit gates.

use aztec::protocol::traits::{Deserialize, Packable, Serialize};

pub global PUB_KEY_LIMBS: u32 = 12;
pub global SIGNATURE_LIMBS: u32 = 6;

#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Signature {
    pub limbs: [u128; SIGNATURE_LIMBS],
}

fn limbs_to_bytes<let N: u32, let M: u32>(limbs: [Field; N]) -> [u8; M] {
    let mut out: [u8; M] = [0; M];
    for i in 0..N {
        let bytes: [u8; 16] = limbs[i].to_be_bytes();
        for j in 0..16 {
            out[i * 16 + j] = bytes[j];
        }
    }
    out
}

pub fn pub_key_to_bytes(pub_key: [Field; PUB_KEY_LIMBS]) -> [u8; 192] {
    limbs_to_bytes(pub_key)
}

/// Returns whether `signature` is a valid BLS signature by `pub_key` over the 32 big-endian bytes of `message_hash`.
/// Returns false and does not panic on a malformed signature. The caller must first check that the `TeeRegistry`
/// registered `pub_key`, because the registry checks that the key is a valid G2 point.
pub unconstrained fn verify_signature(
    pub_key: [Field; PUB_KEY_LIMBS],
    signature: Signature,
    message_hash: Field,
) -> bool {
    let sig_bytes: [u8; 96] = limbs_to_bytes(signature.limbs.map(|limb: u128| limb as Field));
    let msg_bytes: [u8; 32] = message_hash.to_be_bytes();
    bls12_381_verify::verify(pub_key_to_bytes(pub_key), sig_bytes, msg_bytes)
}
