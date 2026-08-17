# Dev. Account and region are in infra/oxide/envs.json; only bootstrap-specific settings live here.

l1_chain_id = "11155111" # Sepolia

# 30-keys identity inputs. **Every ARN below is a placeholder.** They are Identity Center role ARNs —
# account-specific, with a generated suffix — so nothing in this repo can derive them. An apply fails
# on them rather than provisioning a key nobody can administer: IAM rejects a non-existent principal
# in a trust policy. Replace all three with the dev account's real AdministratorAccess role ARN before
# applying 30-keys.
key_provisioning_role_arn = "arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"
key_admin_role_arns       = ["arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"]
human_signer_role_arns    = ["arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"]

# `none` emits no step-up condition, so the SSO role above can sign directly. Correct here and only
# here: both of this root's provisioned keys are A1/A4 (the upstream module refuses `none` on A2), the
# operator running the deploy *is* the human, and dev holds nothing. `principal-tag` is the wrong
# default for this estate until the AuthNMethod attribute is confirmed emitted by the live tenant —
# a tag that is never set fails closed and takes the human signing path with it.
key_step_up_mechanism = "none"

# Confirmed live 2026-08-15 against 936303389581 (`aws organizations describe-organization`). It gates
# `kms:Sign` only — never administration — so a wrong value could not have locked anyone out of a key.
organization_id = "o-52h87hybly"

# Disposable: lets `bootstrap destroy` run at all, and sets the key deletion window to AWS's 7-day
# minimum instead of 30. Must be set BEFORE 30-keys is applied.
ephemeral = true
