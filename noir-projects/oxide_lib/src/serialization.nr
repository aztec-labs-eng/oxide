//! Byte serialization for the sha256 hashes Oxide recomputes in Solidity and TypeScript.

/// Serialize Field elements to 32-byte big-endian words and concatenate.
pub fn fields_to_be_bytes<let N: u32>(fields: [Field; N]) -> [u8; N * 32] {
    let mut bytes: [u8; N * 32] = [0; N * 32];
    for i in 0..N {
        let word: [u8; 32] = fields[i].to_be_bytes();
        for j in 0..32 {
            bytes[i * 32 + j] = word[j];
        }
    }
    bytes
}
