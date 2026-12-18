use aztec::macros::aztec;

mod authorization;
mod content_hash;
mod test;

/// Turns a credential into deposit authorizations for portals.
///
/// A tier names one policy of a credentials contract. Its limits give, per portal, the largest amount of one deposit
/// that a holder of a credential for that policy can authorize. The owner can only add tiers and set a limit that is
/// not set. Nothing changes or removes a tier or a limit.
///
/// An authorization is one L2 to L1 message to a portal. See `authorization_content_hash` for its content.
#[aztec]
pub contract DepositAuth {
    use crate::authorization::emit_authorizations;
    use aztec::{
        context::calls::PrivateStaticCall,
        macros::{functions::{external, initializer, internal}, storage::storage},
        protocol::{
            abis::function_selector::FunctionSelector,
            address::{AztecAddress, EthAddress},
            traits::{Deserialize, Packable, Serialize, ToField},
        },
        state_vars::{Map, PublicImmutable, PublicMutable},
    };

    /// The largest number of portals in one `authorize_portals` call. A transaction holds at most 8 L2 to L1
    /// messages.
    pub global MAX_AUTHORIZE_PORTALS: u32 = 4;

    /// The holders of one policy of one credentials contract.
    #[derive(Deserialize, Eq, Packable, Serialize)]
    pub struct Tier {
        pub credentials: AztecAddress,
        pub policy_id: u32,
    }

    #[storage]
    struct Storage<Context> {
        owner: PublicImmutable<AztecAddress, Context>,
        /// The id of the next tier.
        tier_count: PublicMutable<u32, Context>,
        tiers: Map<u32, PublicImmutable<Tier, Context>, Context>,
        /// Tier, then portal: the largest amount of one deposit, in the units of the portal's token.
        limits: Map<u32, Map<EthAddress, PublicImmutable<u128, Context>, Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(owner: AztecAddress) {
        self.storage.owner.initialize(owner);
    }

    /// Adds tier `tier_id`, which must be the next id. Thus a second send of the same call fails.
    #[external("public")]
    fn add_tier(tier_id: u32, tier: Tier) {
        assert(self.msg_sender() == self.storage.owner.read(), "caller is not the owner");
        assert(!tier.credentials.is_zero(), "zero credentials address");
        let id = self.storage.tier_count.read();
        assert(tier_id == id, "tier id is not the next id");
        self.storage.tiers.at(id).initialize(tier);
        self.storage.tier_count.write(id + 1);
    }

    /// Sets `tier`'s limit at `portal`. Fails when the limit is already set.
    #[external("public")]
    fn set_limit(tier: u32, portal: EthAddress, cap: u128) {
        assert(self.msg_sender() == self.storage.owner.read(), "caller is not the owner");
        assert(tier < self.storage.tier_count.read(), "unknown tier");
        assert(!portal.is_zero(), "zero portal");
        assert(cap != 0, "zero cap");
        self.storage.limits.at(tier).at(portal).initialize(cap);
    }

    /// Sends one authorization to `portal`: `depositor` can deposit at most `tier`'s limit there in one deposit, until
    /// `deadline`, and each deposit goes to `user`.
    ///
    /// `user` must hold a credential for `held` that is valid through `deadline`, and `tier`'s limit at `portal` must
    /// be at most `held`'s. `salt` is the shared secret salt of the depositor.
    ///
    /// The caller is not checked and no authwit is read, so any account or contract can send the call. Only funds for
    /// `user` can come from the authorization, and only a PXE that has `user`'s credential note can prove the call.
    #[external("private")]
    fn authorize(
        user: AztecAddress,
        portal: EthAddress,
        depositor: EthAddress,
        salt: Field,
        tier: u32,
        held: u32,
        deadline: u64,
    ) {
        self.internal._assert_credential(user, held, deadline);
        emit_authorizations(
            self.context,
            self.storage.limits,
            user,
            salt,
            BoundedVec::<_, 1>::from_array([portal]),
            depositor,
            tier,
            held,
            deadline,
        );
    }

    /// Sends one authorization to each portal in `portals`, each with `tier`'s limit at that portal. Checks the
    /// credential once for the whole list. See `authorize`.
    #[external("private")]
    fn authorize_portals(
        user: AztecAddress,
        portals: BoundedVec<EthAddress, MAX_AUTHORIZE_PORTALS>,
        depositor: EthAddress,
        salt: Field,
        tier: u32,
        held: u32,
        deadline: u64,
    ) {
        self.internal._assert_credential(user, held, deadline);
        emit_authorizations(
            self.context,
            self.storage.limits,
            user,
            salt,
            portals,
            depositor,
            tier,
            held,
            deadline,
        );
    }

    /// Fails unless `user` holds a credential for `held`'s policy that is valid through `deadline`.
    ///
    /// Makes one static call to `held`'s credentials contract, which reads the note and nullifies nothing. A private
    /// read of a tier that is not set fails.
    #[internal("private")]
    fn _assert_credential(user: AztecAddress, held: u32, deadline: u64) {
        let h = self.storage.tiers.at(held).read();
        self.view(PrivateStaticCall::<_, _, ()>::new(
            h.credentials,
            comptime { FunctionSelector::from_signature("assert_valid_until((Field),u32,u64)") },
            "assert_valid_until",
            [user.to_field(), h.policy_id as Field, deadline as Field],
        ));
    }

    #[external("utility")]
    unconstrained fn get_tier_count() -> u32 {
        self.storage.tier_count.read()
    }

    /// Fails when the tier is not set.
    #[external("utility")]
    unconstrained fn get_tier(tier: u32) -> Tier {
        self.storage.tiers.at(tier).read()
    }

    /// Returns 0 when the limit is not set.
    #[external("utility")]
    unconstrained fn get_limit(tier: u32, portal: EthAddress) -> u128 {
        let limit = self.storage.limits.at(tier).at(portal);
        if limit.is_initialized() {
            limit.read()
        } else {
            0
        }
    }
}
