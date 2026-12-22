// TXE does not run the recursive proof check. zkpassport-packages tests it.
mod evaluate;
mod requirements;

use crate::requirements::{CODES_PER_WORD, MAX_NATIONALITIES};
use zkpassport_policy_evaluator_interface::REQUIREMENTS_WORDS;

/// The requirements of a policy, as a caller of `validate_requirements` thinks of them.
pub(crate) struct Requirements<let I: u32, let X: u32> {
    pub(crate) age_min: u8,
    pub(crate) sanctions: u8,
    pub(crate) face_match: u8,
    pub(crate) methods: u8,
    pub(crate) included: [str<3>; I],
    pub(crate) excluded: [str<3>; X],
}

impl<let I: u32, let X: u32> Requirements<I, X> {
    pub(crate) fn pack(self) -> [u128; REQUIREMENTS_WORDS] {
        let mut codes = [0; MAX_NATIONALITIES];
        for i in 0..I {
            codes[i] = code(self.included[i]);
        }
        for i in 0..X {
            codes[I + i] = code(self.excluded[i]);
        }
        pack(
            [self.age_min, self.sanctions, self.face_match, self.methods, I as u8, X as u8],
            codes,
        )
    }
}

pub(crate) fn code(country: str<3>) -> u32 {
    let bytes = country.as_bytes();
    ((bytes[0] as u32) << 16) | ((bytes[1] as u32) << 8) | (bytes[2] as u32)
}

/// Packs the bytes of the header, from the lowest, and the codes.
pub(crate) fn pack<let H: u32>(header: [u8; H], codes: [u32; MAX_NATIONALITIES]) -> [u128; REQUIREMENTS_WORDS] {
    let mut words = [0; REQUIREMENTS_WORDS];
    for i in 0..H {
        words[0] |= (header[i] as u128) << (8 * i as u128);
    }
    for i in 0..MAX_NATIONALITIES {
        words[1 + i / CODES_PER_WORD] |= (codes[i] as u128) << (24 * (i % CODES_PER_WORD) as u128);
    }
    words
}
