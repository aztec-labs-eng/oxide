use crate::content_hash::authorization_content_hash;
use aztec::{context::PrivateContext, protocol::address::{AztecAddress, EthAddress}, state_vars::{Map, PublicImmutable}};
use oxide_lib::recipient_commitment::compute_recipient_commitment;

/// The `limits` storage of `DepositAuth` in a private function: tier, then portal, then the cap of one deposit.
pub type Limits = Map<u32, Map<EthAddress, PublicImmutable<u128, &mut PrivateContext>, &mut PrivateContext>, &mut PrivateContext>;

/// Sends one authorization message to each portal in `portals`.
///
/// Each message lets `depositor` deposit at most `tier`'s limit at that portal in one deposit, until `deadline`, and
/// commits to `user` as the recipient of each deposit. The caller must first make sure that `user` holds a credential
/// for `held` that is valid through `deadline`.
///
/// Fails when `tier` or `held` has no limit at a portal, or when `tier`'s limit at a portal is above `held`'s. The zero
/// address never has a limit.
pub fn emit_authorizations<let N: u32>(
    context: &mut PrivateContext,
    limits: Limits,
    user: AztecAddress,
    salt: Field,
    portals: BoundedVec<EthAddress, N>,
    depositor: EthAddress,
    tier: u32,
    held: u32,
    deadline: u64,
) {
    let recipient_commitment = compute_recipient_commitment(salt, user);
    for i in 0..N {
        if i < portals.len() {
            let portal = portals.get_unchecked(i);
            // A private read of a limit that is not set fails.
            let cap = limits.at(tier).at(portal).read();
            if tier != held {
                assert(cap <= limits.at(held).at(portal).read(), "tier limit above the held tier limit");
            }
            context.message_portal(portal, authorization_content_hash(depositor, recipient_commitment, cap, deadline));
        }
    }
}
