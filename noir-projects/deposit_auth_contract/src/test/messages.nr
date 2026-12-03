// The messages that `authorize` and `authorize_portals` send. TXE does not show the L2 to L1 messages of a call, so
// this test runs `emit_authorizations`, which sends them, in a private context of `DepositAuth` and reads the messages
// from the context.
use crate::{
    authorization::{emit_authorizations, Limits},
    content_hash::authorization_content_hash,
    DepositAuth::{self, MAX_AUTHORIZE_PORTALS},
    test::utils::{depositor, EXPIRY, portal_a, portal_b, SALT, set_limit, setup},
};
use aztec::{protocol::address::EthAddress, state_vars::{Map, StateVariable}};
use oxide_lib::recipient_commitment::compute_recipient_commitment;

// Tier 0's limit equals tier 1's at the first portal and is lower at the second. Two of the four entries are set.
#[test]
unconstrained fn emit_authorizations_sends_one_message_per_portal_with_the_tier_limit() {
    let s = setup();
    set_limit(s, 0, portal_a(), 2000);
    set_limit(s, 1, portal_a(), 2000);
    set_limit(s, 0, portal_b(), 500);
    set_limit(s, 1, portal_b(), 3000);

    let messages = s.env.private_context_at(s.deposit_auth, |context| {
        let limits: Limits = Map::new(context, DepositAuth::storage_layout().limits.slot);
        let portals: BoundedVec<EthAddress, MAX_AUTHORIZE_PORTALS> = BoundedVec::from_array([portal_a(), portal_b()]);
        emit_authorizations(
            context,
            limits,
            s.user,
            SALT,
            portals,
            depositor(),
            0,
            1,
            EXPIRY,
        );
        context.finish().l2_to_l1_msgs
    });

    let recipient_commitment = compute_recipient_commitment(SALT, s.user);
    assert_eq(messages.length, 2);
    assert_eq(messages.array[0].inner.recipient, portal_a());
    assert_eq(
        messages.array[0].inner.content,
        authorization_content_hash(depositor(), recipient_commitment, 2000, EXPIRY),
    );
    assert_eq(messages.array[1].inner.recipient, portal_b());
    assert_eq(
        messages.array[1].inner.content,
        authorization_content_hash(depositor(), recipient_commitment, 500, EXPIRY),
    );
}
