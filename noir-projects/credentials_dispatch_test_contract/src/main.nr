use aztec::macros::aztec;

/// A contract for the TXE tests of `zkpassport_credentials_contract`. It is not deployed on a network.
///
/// It sends `issue` to a credentials contract from an address that is not the user, two times in one transaction.
#[aztec]
pub contract CredentialsDispatchTest {
    use aztec::{
        context::calls::PrivateCall,
        macros::functions::external,
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
    };

    /// Calls `issue(user, policy_id, 1)` on `credentials` for each of `users`, in their order.
    #[external("private")]
    fn issue_twice(credentials: AztecAddress, users: [AztecAddress; 2], policy_id: u128) {
        for user in users {
            self.call(PrivateCall::<_, _, ()>::new(
                credentials,
                comptime { FunctionSelector::from_signature("issue((Field),u128,u8)") },
                "issue",
                [user.to_field(), policy_id as Field, 1],
            ));
        }
    }
}
