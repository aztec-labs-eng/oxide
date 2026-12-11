//! ECDSA P-384 note signatures. The enclave signs SHA-384 over the encoded `TeeSignedData`: each serialized field as
//! 32 bytes big-endian. The check runs in Brillig through `p384_ecdsa`, so it costs PXE time and no gates.

use aztec::protocol::traits::{Deserialize, Packable, Serialize};

/// An ECDSA P-384 signature `(r, s)`, each scalar as three 16-byte big-endian limbs.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Signature {
    pub r: [u128; 3],
    pub s: [u128; 3],
}

/// The 48 big-endian bytes of three 16-byte limbs.
fn limbs_to_bytes(limbs: [u128; 3]) -> [u8; 48] {
    let mut out: [u8; 48] = [0; 48];
    for i in 0..3 {
        let bytes: [u8; 16] = (limbs[i] as Field).to_be_bytes();
        for j in 0..16 {
            out[16 * i + j] = bytes[j];
        }
    }
    out
}

/// The bytes a note signature covers: each field as 32 bytes big-endian.
fn message_bytes<let N: u32>(fields: [Field; N]) -> [u8; N * 32] {
    let mut out: [u8; N * 32] = [0; N * 32];
    for i in 0..N {
        let bytes: [u8; 32] = fields[i].to_be_bytes();
        for j in 0..32 {
            out[32 * i + j] = bytes[j];
        }
    }
    out
}

/// Whether `signature` signs `SHA-384(message_bytes(signed_fields))` under the P-384 key whose X and Y are
/// `public_key[0..3]` and `public_key[3..6]`. Returns false, and does not panic, for any invalid input.
pub unconstrained fn verify<let N: u32>(
    public_key: [u128; 6],
    signature: Signature,
    signed_fields: [Field; N],
) -> bool {
    p384_ecdsa::verify(
        p384_ecdsa::PublicKey {
            x: limbs_to_bytes([public_key[0], public_key[1], public_key[2]]),
            y: limbs_to_bytes([public_key[3], public_key[4], public_key[5]]),
        },
        p384_ecdsa::Signature { r: limbs_to_bytes(signature.r), s: limbs_to_bytes(signature.s) },
        message_bytes(signed_fields),
    )
}

/// The 96-byte `X || Y` encoding of a P-384 key from its six 16-byte limbs.
pub fn public_key_bytes(public_key: [Field; 6]) -> [u8; 96] {
    let mut out: [u8; 96] = [0; 96];
    for i in 0..6 {
        // `to_be_bytes::<16>` aborts on any value >= 2^128, enforcing each limb fits in 16 bytes.
        let bytes: [u8; 16] = public_key[i].to_be_bytes();
        for j in 0..16 {
            out[16 * i + j] = bytes[j];
        }
    }
    out
}
