use super::{k1_verify::Signature, strict_mode::is_strict_mode};
use aztec::{oracle::capsules, protocol::{address::AztecAddress, hash::{poseidon2_hash, sha256_to_field}}};

global OXIDE_TOKEN_WITHDRAWAL_SIGNATURE_CAPSULE_SLOT: Field =
    sha256_to_field("OXIDE_TOKEN::WITHDRAWAL_SIGNATURE".as_bytes());

/// The TEE signature over `content_hash`, which the wallet put in a capsule before this call. `withdraw` emits
/// it in the `Withdraw` event, the only record of the withdrawal that outlives the burn tx.
pub unconstrained fn load_withdrawal_signature(contract_address: AztecAddress, content_hash: Field) -> Signature {
    let signature_capsule_slot = poseidon2_hash(
        [OXIDE_TOKEN_WITHDRAWAL_SIGNATURE_CAPSULE_SLOT, content_hash],
    );

    let signature: Option<Signature> = capsules::load::<Signature>(
        contract_address,
        signature_capsule_slot,
        AztecAddress::zero(),
    );

    let strict_mode = is_strict_mode(contract_address);

    // Fail if signature not found in strict mode
    if strict_mode {
        signature.unwrap()
    } else {
        signature.unwrap_or(std::mem::zeroed())
    }
}
