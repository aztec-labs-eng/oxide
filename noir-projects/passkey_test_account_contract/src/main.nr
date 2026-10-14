//! Test-only stand-in for the wallet's passkey account.
//!
//! The account commits its P-256 passkey in the `immutables_hash` of its address preimage with
//! `oxide_lib::account_address::compute_passkey_immutables_hash`, or a set of passkeys with
//! `compute_passkey_set_immutables_hash`, the recipes the refund circuits open. This is the only property the refund
//! tests need. The account is initializerless: no deployment transaction runs, the wallet stores the passkey that
//! signs and the slots of the set in a PXE capsule with the utility `constructor`, and `is_valid_impl` checks them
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
    use oxide_lib::{
        account_address::{compute_passkey_immutables_hash, compute_passkey_set_immutables_hash, PasskeyPublicKey},
        constants::MAX_ACCOUNT_PASSKEYS,
    };

    global PASSKEY_SLOT: Field = comptime { poseidon2_hash_bytes("PASSKEY_TEST_ACCOUNT_PASSKEY".as_bytes()) };

    /// The capsule holds one field per byte of the passkey: `x` in the first 32 slots, `y` in the next 32. The slots
    /// of the passkey set follow, all zero for an account that commits one passkey.
    global PASSKEY_FIELDS: u32 = 64;
    global CAPSULE_FIELDS: u32 = PASSKEY_FIELDS + MAX_ACCOUNT_PASSKEYS;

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
    fn passkey_from_fields(fields: [Field; CAPSULE_FIELDS]) -> PasskeyPublicKey {
        let mut x: [u8; 32] = [0; 32];
        let mut y: [u8; 32] = [0; 32];
        for i in 0..32 {
            x[i] = fields[i] as u8;
            y[i] = fields[32 + i] as u8;
        }
        PasskeyPublicKey { x, y }
    }

    #[contract_library_method]
    fn passkey_set_from_fields(fields: [Field; CAPSULE_FIELDS]) -> [Field; MAX_ACCOUNT_PASSKEYS] {
        let mut passkey_set = [0; MAX_ACCOUNT_PASSKEYS];
        for i in 0..MAX_ACCOUNT_PASSKEYS {
            passkey_set[i] = fields[PASSKEY_FIELDS + i];
        }
        passkey_set
    }

    /// Whether `passkey` is the passkey, or a passkey of the set, that `immutables_hash` commits to.
    #[contract_library_method]
    fn commits_to(
        passkey: PasskeyPublicKey,
        passkey_set: [Field; MAX_ACCOUNT_PASSKEYS],
        immutables_hash: Field,
    ) -> bool {
        let passkey_hash = compute_passkey_immutables_hash(passkey);
        if passkey_set.all(|slot| slot == 0) {
            passkey_hash == immutables_hash
        } else {
            passkey_set.any(|slot| slot == passkey_hash)
                & (compute_passkey_set_immutables_hash(passkey_set) == immutables_hash)
        }
    }

    /// Store the passkey that signs and the slots of the passkey set in the PXE. An account that commits one passkey
    /// passes zero slots. Refuses a passkey that this instance's `immutables_hash` does not commit to.
    #[external("utility")]
    unconstrained fn constructor(pub_key_x: [u8; 32], pub_key_y: [u8; 32], passkey_set: [Field; MAX_ACCOUNT_PASSKEYS]) {
        let passkey = PasskeyPublicKey { x: pub_key_x, y: pub_key_y };
        let instance = get_contract_instance(self.address);
        assert(
            commits_to(passkey, passkey_set, instance.immutables_hash),
            "Passkey does not match the immutables hash, refusing to store",
        );
        let passkey_fields = passkey_to_fields(passkey);
        let mut fields = [0; CAPSULE_FIELDS];
        for i in 0..PASSKEY_FIELDS {
            fields[i] = passkey_fields[i];
        }
        for i in 0..MAX_ACCOUNT_PASSKEYS {
            fields[PASSKEY_FIELDS + i] = passkey_set[i];
        }
        store(self.address, PASSKEY_SLOT, fields, self.address);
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
        let stored: Option<[Field; CAPSULE_FIELDS]> =
            unsafe { load(context.this_address(), PASSKEY_SLOT, context.this_address()) };
        let fields = stored.unwrap_or_else(|| panic(
            "Passkey was not stored in the Private eXecution Environment. Please call `constructor` first",
        ));
        let passkey = passkey_from_fields(fields);

        let instance = get_contract_instance(context.this_address());
        assert(
            commits_to(
                passkey,
                passkey_set_from_fields(fields),
                instance.immutables_hash,
            ),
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
