//! Strict mode tells the contract which of the client's two passes it is running in. Off, in the simulation that
//! collects the effects the TEE signs, a missing signature capsule is substituted with zeros. On, in witness
//! generation for the real transaction, it aborts execution.

use aztec::{oracle::capsules, protocol::{address::AztecAddress, hash::sha256_to_field}};

global STRICT_MODE_CAPSULE_SLOT: Field =
    sha256_to_field("OXIDE_TOKEN::STRICT_MODE_CAPSULE_SLOT".as_bytes());

pub unconstrained fn is_strict_mode(contract_address: AztecAddress) -> bool {
    capsules::load(
        contract_address,
        STRICT_MODE_CAPSULE_SLOT,
        AztecAddress::zero(),
    )
        .unwrap_or(false)
}
