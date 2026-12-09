//! Verification of LMS signatures (RFC 8554) with the parameter set `LMS_SHA256_M24_H20` and `LMOTS_SHA256_N24_W4`
//! (RFC 9858), the parameter set of the L1 verifier `LmsSignatureLib`.
//!
//! All functions are unconstrained. Use them only in unconstrained code, for example note validation in the PXE.
//! SHA-256 uses the `sha256_compression` black box, so the ACVM runs each compression natively.

pub global LMS_TYPE: u32 = 0x0000000d;
pub global LMOTS_TYPE: u32 = 0x00000007;
pub global HEIGHT: u32 = 20;
pub global N: u32 = 24;
pub global P: u32 = 51;
pub global PUBLIC_KEY_LENGTH: u32 = 48;
pub global SIGNATURE_LENGTH: u32 = 1740;

global Y_OFFSET: u32 = 32;
global LMS_TYPE_OFFSET: u32 = 1256;
global PATH_OFFSET: u32 = 1260;
global D_PBLC: u8 = 0x80;
global D_MESG: u8 = 0x81;
global D_LEAF: u8 = 0x82;
global D_INTR: u8 = 0x83;
global SHA256_IV: [u32; 8] =
    [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

/// Returns true if `signature` is a valid signature of `message` under `public_key`. The public key is
/// `u32(LMS_TYPE) || u32(LMOTS_TYPE) || I || T[1]`. Returns false, and does not fail, for a malformed key or signature.
pub unconstrained fn verify<let M: u32>(
    public_key: [u8; PUBLIC_KEY_LENGTH],
    message: BoundedVec<u8, M>,
    signature: [u8; SIGNATURE_LENGTH],
) -> bool {
    if (read_u32(public_key, 0) != LMS_TYPE) | (read_u32(public_key, 4) != LMOTS_TYPE) {
        false
    } else {
        let mut identifier: [u8; 16] = [0; 16];
        for i in 0..16 {
            identifier[i] = public_key[8 + i];
        }
        let root = compute_root(identifier, message, signature);
        if root.is_none() {
            false
        } else {
            let root = root.unwrap_unchecked();
            let mut equal = true;
            for i in 0..N {
                equal = equal & (root[i] == public_key[24 + i]);
            }
            equal
        }
    }
}

/// Returns the tree root `T[1]` that `signature` gives for `message` under the key identifier `identifier`
/// (RFC 8554, Algorithm 6a). Returns none for a signature with a wrong type or a leaf index out of range.
pub unconstrained fn compute_root<let M: u32>(
    identifier: [u8; 16],
    message: BoundedVec<u8, M>,
    signature: [u8; SIGNATURE_LENGTH],
) -> Option<[u8; N]> {
    let q = read_u32(signature, 0);
    if (read_u32(signature, 4) != LMOTS_TYPE)
        | (read_u32(signature, LMS_TYPE_OFFSET) != LMS_TYPE)
        | (q >= (1 << HEIGHT)) {
        Option::none()
    } else {
        let digits = message_digits(identifier, q, message, signature);
        let ots_key = ots_public_key(identifier, q, digits, signature);
        Option::some(leaf_to_root(identifier, q, ots_key, signature))
    }
}

/// The 48 base-16 digits of `Q = H(I || u32(q) || D_MESG || C || message)`, then the 3 digits of `Cksm(Q)`.
unconstrained fn message_digits<let M: u32>(
    identifier: [u8; 16],
    q: u32,
    message: BoundedVec<u8, M>,
    signature: [u8; SIGNATURE_LENGTH],
) -> [u32; P] {
    let mut preimage: [u8; 46 + M] = [0; 46 + M];
    for i in 0..16 {
        preimage[i] = identifier[i];
    }
    write_u32(&mut preimage, 16, q);
    preimage[20] = D_MESG;
    preimage[21] = D_MESG;
    for i in 0..N {
        preimage[22 + i] = signature[8 + i];
    }
    for i in 0..message.len() {
        preimage[46 + i] = message.get_unchecked(i);
    }
    let q_hash = sha256_24(preimage, 46 + message.len());

    let mut digits: [u32; P] = [0; P];
    let mut sum: u32 = 0;
    for i in 0..(2 * N) {
        let byte = q_hash[i / 2] as u32;
        digits[i] = if i % 2 == 0 { byte >> 4 } else { byte & 0xf };
        sum += 15 - digits[i];
    }
    let checksum = sum << 4;
    digits[48] = (checksum >> 12) & 0xf;
    digits[49] = (checksum >> 8) & 0xf;
    digits[50] = (checksum >> 4) & 0xf;
    digits
}

/// The LM-OTS public key `Kc = H(I || u32(q) || D_PBLC || z[0] || ... || z[50])`, where chain `i` runs from
/// digit `i` to step 14 (RFC 8554, Algorithm 4b). Each chain step hashes `I || u32(q) || u16(i) || u8(j) || tmp`,
/// 47 bytes and so one SHA-256 block, that this function builds directly as 32-bit words.
unconstrained fn ots_public_key(
    identifier: [u8; 16],
    q: u32,
    digits: [u32; P],
    signature: [u8; SIGNATURE_LENGTH],
) -> [u8; N] {
    let mut id_words: [u32; 4] = [0; 4];
    for k in 0..4 {
        id_words[k] = read_u32(identifier, 4 * k);
    }
    let mut preimage: [u8; 22 + P * N] = [0; 22 + P * N];
    for k in 0..16 {
        preimage[k] = identifier[k];
    }
    write_u32(&mut preimage, 16, q);
    preimage[20] = D_PBLC;
    preimage[21] = D_PBLC;
    for i in 0..P {
        let mut d: [u32; 6] = [0; 6];
        for k in 0..6 {
            d[k] = read_u32(signature, Y_OFFSET + N * i + 4 * k);
        }
        for j in digits[i]..15 {
            let block: [u32; 16] = [
                id_words[0],
                id_words[1],
                id_words[2],
                id_words[3],
                q,
                (i << 16) | (j << 8) | (d[0] >> 24),
                ((d[0] & 0xffffff) << 8) | (d[1] >> 24),
                ((d[1] & 0xffffff) << 8) | (d[2] >> 24),
                ((d[2] & 0xffffff) << 8) | (d[3] >> 24),
                ((d[3] & 0xffffff) << 8) | (d[4] >> 24),
                ((d[4] & 0xffffff) << 8) | (d[5] >> 24),
                ((d[5] & 0xffffff) << 8) | 0x80,
                0,
                0,
                0,
                47 * 8,
            ];
            let state = std::hash::sha256_compression(block, SHA256_IV);
            d = [state[0], state[1], state[2], state[3], state[4], state[5]];
        }
        for k in 0..6 {
            write_u32(&mut preimage, 22 + N * i + 4 * k, d[k]);
        }
    }
    sha256_24(preimage, 22 + P * N)
}

/// Hashes the leaf `T[2^h + q] = H(I || u32(2^h + q) || D_LEAF || Kc)`, then each node up the authentication path:
/// `T[r] = H(I || u32(r) || D_INTR || T[2r] || T[2r + 1])` (RFC 8554, Algorithm 6a).
unconstrained fn leaf_to_root(
    identifier: [u8; 16],
    q: u32,
    ots_key: [u8; N],
    signature: [u8; SIGNATURE_LENGTH],
) -> [u8; N] {
    let mut node_number = (1 << HEIGHT) + q;
    let mut leaf: [u8; 46] = [0; 46];
    for k in 0..16 {
        leaf[k] = identifier[k];
    }
    write_u32(&mut leaf, 16, node_number);
    leaf[20] = D_LEAF;
    leaf[21] = D_LEAF;
    for k in 0..N {
        leaf[22 + k] = ots_key[k];
    }
    let mut node = sha256_24(leaf, 46);

    let mut interior: [u8; 70] = [0; 70];
    for k in 0..16 {
        interior[k] = identifier[k];
    }
    interior[20] = D_INTR;
    interior[21] = D_INTR;
    for level in 0..HEIGHT {
        write_u32(&mut interior, 16, node_number / 2);
        let sibling = PATH_OFFSET + N * level;
        for k in 0..N {
            if node_number % 2 == 1 {
                interior[22 + k] = signature[sibling + k];
                interior[46 + k] = node[k];
            } else {
                interior[22 + k] = node[k];
                interior[46 + k] = signature[sibling + k];
            }
        }
        node = sha256_24(interior, 70);
        node_number /= 2;
    }
    node
}

/// SHA-256 of the first `len` bytes of `data`, truncated to 24 bytes (SHA-256/192).
unconstrained fn sha256_24<let L: u32>(data: [u8; L], len: u32) -> [u8; N] {
    let mut state = SHA256_IV;
    let blocks = (len + 9 + 63) / 64;
    let bit_length = (len as u64) * 8;
    for b in 0..blocks {
        let mut words: [u32; 16] = [0; 16];
        for k in 0..64 {
            let position = b * 64 + k;
            let byte: u32 = if position < len {
                data[position] as u32
            } else if position == len {
                0x80
            } else if (b == blocks - 1) & (k >= 56) {
                ((bit_length >> ((8 * (63 - k)) as u64)) & 0xff) as u32
            } else {
                0
            };
            words[k / 4] = words[k / 4] | (byte << (8 * (3 - (k % 4))));
        }
        state = std::hash::sha256_compression(words, state);
    }
    let mut out: [u8; N] = [0; N];
    for i in 0..6 {
        write_u32(&mut out, 4 * i, state[i]);
    }
    out
}

unconstrained fn read_u32<let L: u32>(bytes: [u8; L], offset: u32) -> u32 {
    ((bytes[offset] as u32) << 24)
        | ((bytes[offset + 1] as u32) << 16)
        | ((bytes[offset + 2] as u32) << 8)
        | (bytes[offset + 3] as u32)
}

unconstrained fn write_u32<let L: u32>(bytes: &mut [u8; L], offset: u32, value: u32) {
    bytes[offset] = (value >> 24) as u8;
    bytes[offset + 1] = (value >> 16) as u8;
    bytes[offset + 2] = (value >> 8) as u8;
    bytes[offset + 3] = value as u8;
}

mod tests;
mod test_vectors;
