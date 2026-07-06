use aztec::{
    oracle::capsules,
    protocol::{address::AztecAddress, hash::{poseidon2_hash, sha256_to_field}},
};

pub global OXIDE_TOKEN_SEED_CAPSULE_SLOT: Field =
    sha256_to_field("OXIDE_TOKEN::RANDOMNESS_SEED".as_bytes());

pub unconstrained fn next_randomness(contract_address: AztecAddress) -> Field {
    let seed = capsules::load(
        contract_address,
        OXIDE_TOKEN_SEED_CAPSULE_SLOT,
        AztecAddress::zero(),
    )
        .unwrap();

    let randomness_index = next_randomness_index(contract_address);

    poseidon2_hash([seed, randomness_index as Field])
}

// A nonce for creating randomness for notes or withdrawal messages, that can be repeatable by setting the randomness index manually.
global OXIDE_TOKEN_RANDOMNESS_INDEX_CAPSULE_SLOT: Field =
    sha256_to_field("OXIDE_TOKEN::RANDOMNESS_INDEX".as_bytes());

unconstrained fn next_randomness_index(contract_address: AztecAddress) -> Field {
    let current_index = capsules::load(
        contract_address,
        OXIDE_TOKEN_RANDOMNESS_INDEX_CAPSULE_SLOT,
        AztecAddress::zero(),
    )
        .unwrap_or(0);

    store_randomness_index(contract_address, current_index + 1);

    current_index
}

pub unconstrained fn store_randomness_index(
    contract_address: AztecAddress,
    randomness_index: Field,
) {
    capsules::store(
        contract_address,
        OXIDE_TOKEN_RANDOMNESS_INDEX_CAPSULE_SLOT,
        randomness_index,
        AztecAddress::zero(),
    )
}
