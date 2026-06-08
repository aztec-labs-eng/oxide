use super::{effects::emit_withdrawal_effect, k1_verify::Signature, strict_mode::is_strict_mode};
use aztec::{
    context::PrivateContext,
    oracle::capsules,
    protocol::{
        address::{AztecAddress, EthAddress},
        hash::{poseidon2_hash, sha256_to_field},
        traits::{Serialize, ToField},
    },
};

global WITHDRAWAL_PUBLISHING_TAG: Field = sha256_to_field("withdrawalPublishing".as_bytes());

pub fn publish_withdrawal(
    context: &mut PrivateContext,
    content_hash: Field,
    l1_recipient: EthAddress,
    amount: u128,
    processor_tip: u128,
    prover_tip: u128,
    randomness: Field,
) {
    // Safety: Signature is not enforced by the protocol.
    let signature = unsafe { load_withdrawal_signature(context.this_address(), content_hash) };

    // Send an unencrypted private log, so a third-party finaliser using only publicly available information
    // can recover the exact preimage the L1 portal will need.
    let mut serialized = BoundedVec::new();
    serialized.push(WITHDRAWAL_PUBLISHING_TAG);
    serialized.push(l1_recipient.to_field());
    serialized.push(amount.to_field());
    serialized.push(processor_tip.to_field());
    serialized.push(prover_tip.to_field());
    serialized.push(randomness);
    serialized.extend_from_array(signature.serialize());

    context
        .emit_private_log_vec_unsafe(
            0, // We don't use tags
            serialized,
        );

    // Safety: Offchain effects are by definition unconstrained.
    unsafe { emit_withdrawal_effect(l1_recipient, amount, processor_tip, prover_tip, randomness) };
}

global ASSERTED_TOKEN_WITHDRAWAL_SIGNATURE_CAPSULE_SLOT: Field =
    sha256_to_field("ASSERTED_TOKEN::WITHDRAWAL_SIGNATURE".as_bytes());

unconstrained fn load_withdrawal_signature(
    contract_address: AztecAddress,
    content_hash: Field,
) -> Signature {
    let signature_capsule_slot = poseidon2_hash([
        ASSERTED_TOKEN_WITHDRAWAL_SIGNATURE_CAPSULE_SLOT,
        content_hash,
    ]);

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
