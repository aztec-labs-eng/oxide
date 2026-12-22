use aztec::protocol::{
    address::AztecAddress,
    hash::{poseidon2_hash_with_separator, sha256_to_field},
    traits::{Deserialize, Packable, Serialize, ToField},
};
use zkpassport_policy_evaluator_interface::CompiledRequirements;

/// The number of words of a metadata URL. Each word holds 31 bytes, with zeros after the last character.
pub global METADATA_URL_WORDS: u32 = 4;

global DOM_SEP__POLICY_ID: Field = sha256_to_field("ZKPASSPORT_CREDENTIALS::POLICY_ID".as_bytes());

/// The part of a policy that nothing changes.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct PolicyConfig {
    pub owner: AztecAddress,
    /// The hash of `policy_scope`, as a proof for the policy carries it.
    pub scope: Field,
    /// The rule of one account per passport. It has no end.
    pub enforce_uniqueness: bool,
    /// The owner can issue credentials without a proof, and name others that can.
    pub owner_issuable: bool,
    /// The owner and the issuers can ban an account.
    pub owner_bannable: bool,
    /// The owner can change the terms.
    pub owner_editable: bool,
}

/// One version of the terms of a policy: what `issue` checks, and how long a credential lasts.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct PolicyTerms {
    pub evaluator: AztecAddress,
    pub compiled: CompiledRequirements,
    /// In seconds.
    pub credential_duration: u64,
}

/// The part of a policy that changes with a delay. All zeros is a new policy.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct PolicyStatus {
    pub terms_version: u32,
    /// The time of the `retire` call, or 0.
    pub retired_at: u64,
}

/// What a policy says about one account. It changes with a delay. All zeros is an account that was never banned.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Standing {
    pub banned: bool,
    /// The number of bans so far. A credential is valid only with the count that it was issued with, so a ban ends each
    /// credential that the account holds, and `unban` does not restore them.
    pub ban_count: u32,
}

#[derive(Deserialize, Eq, Serialize)]
pub struct Policy {
    pub config: PolicyConfig,
    pub status: PolicyStatus,
    pub terms: PolicyTerms,
}

/// The id of the policy that `creator` creates with `salt`: the low 128 bits of a hash of the two.
pub fn compute_policy_id(creator: AztecAddress, salt: u128) -> u128 {
    poseidon2_hash_with_separator([creator.to_field(), salt as Field], DOM_SEP__POLICY_ID) as u128
}

/// The scope that a wallet asks zkPassport for a proof with: the id as 32 bytes of hex, as `policyScope` on L1.
pub fn policy_scope(policy_id: u128) -> str<66> {
    let bytes: [u8; 32] = (policy_id as Field).to_be_bytes();
    let digit = |nibble: u8| if nibble < 10 {
        nibble + 48
    } else {
        nibble + 87
    };
    let mut hex = [0; 66];
    hex[0] = 48; // "0"
    hex[1] = 120; // "x"
    for i in 0..32 {
        hex[2 + 2 * i] = digit(bytes[i] / 16);
        hex[3 + 2 * i] = digit(bytes[i] % 16);
    }
    hex.as_str_unchecked()
}

/// The hash of `policy_scope`, as the ZKPassport SDK computes it.
pub(crate) fn policy_scope_hash(policy_id: u128) -> Field {
    sha256_to_field(policy_scope(policy_id).as_bytes())
}
