//! Test-only stand-in for the wallet's passkey account.
//!
//! The account has exactly one P-256 passkey and commits it in the `immutables_hash` of its address preimage with
//! `oxide_lib::account_address::compute_passkey_immutables_hash`, the recipe the refund circuits open. This is the
//! only property the refund tests need. The account is initializerless: no deployment transaction runs, the wallet
//! stores the passkey in a PXE capsule with the utility `constructor`, and `is_valid_impl` checks the stored key
//! against the `immutables_hash` on every use.
//!
//! Transactions are authorized with a plain ECDSA signature over `sha256(outer_hash)`, as in the upstream
//! `EcdsaRAccount`. Only the refund circuits verify a full WebAuthn assertion.
use aztec::{macros::{aztec, AztecConfig}, messages::discovery::do_sync_state_no_op};

#[aztec(AztecConfig::new().custom_sync_state(do_sync_state_no_op))]
pub contract PasskeyTestAccount {
    use aztec::{
        authwit::{account::AccountActions, entrypoint::app::AppPayload},
        context::PrivateContext,
        macros::functions::{allow_phase_change, external, view},
        oracle::{
            auth_witness::get_auth_witness_as_bytes,
            capsules::{load, store},
            get_contract_instance::get_contract_instance,
        },
        protocol::hash::poseidon2_hash_bytes,
    };
    use oxide_lib::account_address::{compute_passkey_immutables_hash, PasskeyPublicKey};

    global PASSKEY_SLOT: Field = comptime { poseidon2_hash_bytes("PASSKEY_TEST_ACCOUNT_PASSKEY".as_bytes()) };

    /// The capsule holds one field per byte: `x` in the first 32 slots, `y` in the last 32.
    global PASSKEY_FIELDS: u32 = 64;

    #[contract_library_method]
    fn passkey_to_fields(passkey: PasskeyPublicKey) -> [Field; PASSKEY_FIELDS] {
        let mut fields: [Field; PASSKEY_FIELDS] = [0; PASSKEY_FIELDS];
        for i in 0..32 {
            fields[i] = passkey.x[i] as Field;
            fields[32 + i] = passkey.y[i] as Field;
        }
        fields
    }

    #[contract_library_method]
    fn passkey_from_fields(fields: [Field; PASSKEY_FIELDS]) -> PasskeyPublicKey {
        let mut x: [u8; 32] = [0; 32];
        let mut y: [u8; 32] = [0; 32];
        for i in 0..32 {
            x[i] = fields[i] as u8;
            y[i] = fields[32 + i] as u8;
        }
        PasskeyPublicKey { x, y }
    }

    /// Store the passkey in the PXE. Refuses a key that does not hash to this instance's `immutables_hash`.
    #[external("utility")]
    unconstrained fn constructor(pub_key_x: [u8; 32], pub_key_y: [u8; 32]) {
        let passkey = PasskeyPublicKey { x: pub_key_x, y: pub_key_y };
        let instance = get_contract_instance(self.address);
        assert_eq(
            compute_passkey_immutables_hash(passkey),
            instance.immutables_hash,
            "Passkey does not match the immutables hash, refusing to store",
        );
        store(
            self.address,
            PASSKEY_SLOT,
            passkey_to_fields(passkey),
            self.address,
        );
    }

    #[external("private")]
    #[allow_phase_change]
    fn entrypoint(app_payload: AppPayload, fee_payment_method: u8, cancellable: bool) {
        let actions = AccountActions::init(self.context, is_valid_impl);
        actions.entrypoint(app_payload, fee_payment_method, cancellable);
    }

    #[external("private")]
    #[view]
    fn verify_private_authwit(inner_hash: Field) -> Field {
        let actions = AccountActions::init(self.context, is_valid_impl);
        actions.verify_private_authwit(inner_hash)
    }

    #[contract_library_method]
    fn is_valid_impl(context: &mut PrivateContext, outer_hash: Field) -> bool {
        // Safety: the passkey in the capsule is checked against the immutables_hash of this instance below.
        let stored: Option<[Field; PASSKEY_FIELDS]> =
            unsafe { load(context.this_address(), PASSKEY_SLOT, context.this_address()) };
        let passkey = passkey_from_fields(stored.unwrap_or_else(|| panic(
            "Passkey was not stored in the Private eXecution Environment. Please call `constructor` first",
        )));

        let instance = get_contract_instance(context.this_address());
        assert_eq(
            compute_passkey_immutables_hash(passkey),
            instance.immutables_hash,
            "Immutables do not match instance immutables_hash",
        );

        // Safety: the witness is only used as a "magical value" that makes the signature verification below pass.
        let signature: [u8; 64] = unsafe { get_auth_witness_as_bytes(outer_hash) };

        // Noir expects the hash of the message as input to the ECDSA verification.
        let outer_hash_bytes: [u8; 32] = outer_hash.to_be_bytes();
        let hashed_message: [u8; 32] = sha256::digest(outer_hash_bytes);
        std::ecdsa_secp256r1::verify_signature(passkey.x, passkey.y, signature, hashed_message)
    }
}
