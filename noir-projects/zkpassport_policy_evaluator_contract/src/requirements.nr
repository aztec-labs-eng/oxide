//! Version 1 of the requirements of a policy: the fields of L1's `PolicyEvaluatorV2.PolicyRequirements`.
//!
//! Word 0 is the header. Its bytes, from the lowest:
//!
//! - byte 0: the minimum age, or 0 for no age check. At most 99.
//! - byte 1: sanctions. 0 for no check, 1 for normal, 2 for strict.
//! - byte 2: the face match. 0 for no check, 1 for regular, 2 for strict.
//! - byte 3: the accepted verification methods, a sum of `METHODS_*`. 0 accepts tier 1.
//! - byte 4: the number of included nationalities, or 0 for no check.
//! - byte 5: the number of excluded nationalities, or 0 for no check.
//! - the other bytes are 0.
//!
//! Words 1 to 31 hold the included nationalities, then the excluded nationalities, 5 to a word from the lowest bits. A
//! nationality is an ISO alpha-3 code as a 24-bit number, `(b0 << 16) | (b1 << 8) | b2`. Each list is strictly
//! ascending. The bits that hold no code are 0.

use aztec::protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField};
use zkpassport_aztec_verifier::{
    commitments::{nationality_exclusion_commitment_sorted, nationality_inclusion_commitment_sorted},
    constants::{
        FACE_MATCH_MODE_STRICT, VERIFICATION_METHOD_ICAO_CHIP, VERIFICATION_METHOD_UIDAI_AADHAAR,
        VERIFICATION_TIER_GOVERNMENT_SIGNED,
    },
    query::Query,
    verify::ServiceConfig,
};
use zkpassport_policy_evaluator_interface::{CHECKS_FIELDS, CompiledRequirements, REQUIREMENTS_WORDS};

pub(crate) global SANCTIONS_STRICT: u8 = 2;

/// Each method of tier 1, the IDs that their issuer signed.
pub(crate) global METHODS_TIER_1: u8 = 1;
/// The chip of a passport or of an ID card.
pub(crate) global METHODS_ICAO_CHIP: u8 = 2;
/// An Aadhaar. The library accepts it only with a strict face match and no nationality check.
pub(crate) global METHODS_UIDAI_AADHAAR: u8 = 4;

pub(crate) global CODES_PER_WORD: u32 = 5;
/// The largest number of nationalities in the two lists together.
pub(crate) global MAX_NATIONALITIES: u32 = (REQUIREMENTS_WORDS - 1) * CODES_PER_WORD;

// The function for each number of commitments of a proof: the bind and one for each check.
global EVALUATE_SELECTORS: [u32; 6] = comptime {
    [
        FunctionSelector::from_signature("evaluate_1((Field),Field,Field,[Field;8],bool)").to_field() as u32,
        FunctionSelector::from_signature("evaluate_2((Field),Field,Field,[Field;8],bool)").to_field() as u32,
        FunctionSelector::from_signature("evaluate_3((Field),Field,Field,[Field;8],bool)").to_field() as u32,
        FunctionSelector::from_signature("evaluate_4((Field),Field,Field,[Field;8],bool)").to_field() as u32,
        FunctionSelector::from_signature("evaluate_5((Field),Field,Field,[Field;8],bool)").to_field() as u32,
        FunctionSelector::from_signature("evaluate_6((Field),Field,Field,[Field;8],bool)").to_field() as u32,
    ]
};

/// The requirements as the private functions read them. A value of 0 asks for no check.
pub(crate) struct Checks {
    age_min: u8,
    sanctions: u8,
    face_match: u8,
    methods: u8,
    nationality_in: Field,
    nationality_out: Field,
}

impl Checks {
    fn to_fields(self) -> [Field; CHECKS_FIELDS] {
        [
            self.age_min as Field,
            self.sanctions as Field,
            self.face_match as Field,
            self.methods as Field,
            self.nationality_in,
            self.nationality_out,
            0,
            0,
        ]
    }

    /// Reads what `compile` returned.
    pub(crate) fn from_fields(fields: [Field; CHECKS_FIELDS]) -> Self {
        Checks {
            age_min: fields[0] as u8,
            sanctions: fields[1] as u8,
            face_match: fields[2] as u8,
            methods: fields[3] as u8,
            nationality_in: fields[4],
            nationality_out: fields[5],
        }
    }

    /// The query for a proof of `user` with `K` subproofs. Verification fails for another number of checks.
    pub(crate) fn query<let K: u32>(self, user: AztecAddress) -> Query<K, 0, 1, 1> {
        let mut query = Query::sized(user);
        if self.age_min != 0 {
            query.add_age_min(self.age_min);
        }
        if self.nationality_in != 0 {
            query.add_nationality_in_commitment(self.nationality_in);
        }
        if self.nationality_out != 0 {
            query.add_nationality_out_commitment(self.nationality_out);
        }
        if self.sanctions != 0 {
            query.add_sanctions(self.sanctions == SANCTIONS_STRICT);
        }
        if self.face_match != 0 {
            query.add_face_match(self.face_match);
        }
        query
    }

    /// `config` with the accepted verification methods. A config with none accepts tier 1.
    pub(crate) fn accept_methods(self, config: ServiceConfig) -> ServiceConfig {
        let mut config = config;
        if self.methods & METHODS_TIER_1 != 0 {
            config = config.allow_tier(VERIFICATION_TIER_GOVERNMENT_SIGNED);
        }
        if self.methods & METHODS_ICAO_CHIP != 0 {
            config = config.allow_method(VERIFICATION_METHOD_ICAO_CHIP);
        }
        if self.methods & METHODS_UIDAI_AADHAAR != 0 {
            config = config.allow_method(VERIFICATION_METHOD_UIDAI_AADHAAR);
        }
        config
    }
}

/// Fails unless `requirements` has the form above. No policy accepts a proof of tier 2.
pub(crate) fn compile(requirements: [u128; REQUIREMENTS_WORDS]) -> CompiledRequirements {
    let header: [u8; 16] = (requirements[0] as Field).to_le_bytes();
    let (age_min, sanctions, face_match, methods) = (header[0], header[1], header[2], header[3]);
    let (included, excluded) = (header[4] as u32, header[5] as u32);
    assert(age_min < 100, "minimum age above 99");
    assert(sanctions <= SANCTIONS_STRICT, "unknown sanctions mode");
    assert(face_match <= FACE_MATCH_MODE_STRICT, "unknown face match mode");
    assert(methods <= METHODS_TIER_1 + METHODS_ICAO_CHIP + METHODS_UIDAI_AADHAAR, "unknown verification method");
    assert(included + excluded <= MAX_NATIONALITIES, "too many nationalities");
    for i in 6..16 {
        assert(header[i] == 0, "unknown requirement");
    }

    let codes = unpack_codes(requirements);
    let mut inclusion = [0; MAX_NATIONALITIES];
    let mut exclusion = [0; MAX_NATIONALITIES];
    for i in 0..MAX_NATIONALITIES {
        assert((codes[i] != 0) == (i < included + excluded), "wrong number of nationalities");
        if i < included {
            inclusion[i] = codes[i];
        } else if i < included + excluded {
            exclusion[i - included] = codes[i];
        }
    }

    // Each commitment fails unless its list is strictly ascending and each code is three letters A to Z.
    let nationality_in = if included != 0 {
        nationality_inclusion_commitment_sorted(inclusion)
    } else {
        0
    };
    let nationality_out = if excluded != 0 {
        nationality_exclusion_commitment_sorted(exclusion)
    } else {
        0
    };

    let checks = (age_min != 0) as u32
        + (sanctions != 0) as u32
        + (face_match != 0) as u32
        + (included != 0) as u32
        + (excluded != 0) as u32;
    CompiledRequirements {
        selectors: [EVALUATE_SELECTORS[checks], 0],
        checks: Checks { age_min, sanctions, face_match, methods, nationality_in, nationality_out }.to_fields(),
    }
}

fn unpack_codes(requirements: [u128; REQUIREMENTS_WORDS]) -> [u32; MAX_NATIONALITIES] {
    let mut codes = [0; MAX_NATIONALITIES];
    for word in 1..REQUIREMENTS_WORDS {
        let bytes: [u8; 16] = (requirements[word] as Field).to_le_bytes();
        assert(bytes[15] == 0, "unknown requirement");
        for i in 0..CODES_PER_WORD {
            codes[(word - 1) * CODES_PER_WORD + i] =
                (bytes[3 * i] as u32) | ((bytes[3 * i + 1] as u32) << 8) | ((bytes[3 * i + 2] as u32) << 16);
        }
    }
    codes
}
