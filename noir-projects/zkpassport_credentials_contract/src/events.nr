use aztec::{macros::events::event, protocol::{address::AztecAddress, traits::{Deserialize, Serialize}}};

// The public events of L1 for policies and roles. The contract emits none for a credential, which is private.

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyCreated {
    pub policy_id: u128,
    pub owner: AztecAddress,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyRetired {
    pub policy_id: u128,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PausedStatusChanged {
    pub paused: bool,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct AdminUpdated {
    pub old_admin: AztecAddress,
    pub new_admin: AztecAddress,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyEvaluatorUpdated {
    pub old_evaluator: AztecAddress,
    pub new_evaluator: AztecAddress,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct DomainUpdated {
    pub old_domain: Field,
    pub new_domain: Field,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyMetadataURLUpdated {
    pub policy_id: u128,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyRequirementsChanged {
    pub policy_id: u128,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyEvaluatorMigrated {
    pub policy_id: u128,
    pub old_evaluator: AztecAddress,
    pub new_evaluator: AztecAddress,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct PolicyCredentialDurationChanged {
    pub policy_id: u128,
    pub credential_duration: u64,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct IssuerAdded {
    pub policy_id: u128,
    pub issuer: AztecAddress,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct IssuerRemoved {
    pub policy_id: u128,
    pub issuer: AztecAddress,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct AccountBanned {
    pub account: AztecAddress,
    pub policy_id: u128,
}

#[derive(Deserialize, Serialize)]
#[event]
pub struct AccountUnbanned {
    pub account: AztecAddress,
    pub policy_id: u128,
}
