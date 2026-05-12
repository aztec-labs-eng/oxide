use aztec::{oracle::capsules, protocol::{address::AztecAddress, hash::sha256_to_field}};

global STRICT_MODE_CAPSULE_SLOT: Field =
    sha256_to_field("ASSERTED_TOKEN::STRICT_MODE_CAPSULE_SLOT".as_bytes());

pub unconstrained fn is_strict_mode(contract_address: AztecAddress) -> bool {
    capsules::load(
        contract_address,
        STRICT_MODE_CAPSULE_SLOT,
        AztecAddress::zero(),
    )
        .unwrap_or(false)
}
