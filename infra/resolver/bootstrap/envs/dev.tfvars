# Dev resolver. Account and region are in infra/resolver/envs.json; only bootstrap settings live here.

# 30-keys identity inputs. **Every ARN below is a placeholder.** They are Identity Center role ARNs —
# account-specific, with a generated suffix — so nothing in this repo can derive them. An apply fails
# on them rather than provisioning a key nobody can administer: IAM rejects a non-existent principal
# in a trust policy. The signer ARN inside keys/dev.keys.yaml is the same placeholder and needs the
# same value. Replace all of them with the dev account's real AdministratorAccess role ARN before
# applying 30-keys.
key_provisioning_role_arn = "arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"
key_admin_role_arns       = ["arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"]

# Without this the resolver's A1 `deployer` has no human signing path at all: its only grant is to
# `oxide-resolver-deploy`, and `oxide resolver contracts` runs from an operator's SSO session, not as
# that role. `resolver-record-owner` is unaffected — it is A2 and takes the `ops` signer role from the
# manifest, whose gate is that role's trust policy rather than a condition here.
human_signer_role_arns = ["arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"]
key_step_up_mechanism  = "none"

# Confirmed live 2026-08-15 against 936303389581 (`aws organizations describe-organization`). It gates
# `kms:Sign` only — never administration — so a wrong value could not have locked anyone out of a key.
organization_id = "o-52h87hybly"

# Disposable: lets `bootstrap destroy` run at all, and sets the key deletion window to AWS's 7-day
# minimum instead of 30. Must be set BEFORE 30-keys is applied.
ephemeral = true

# Clamped to the operator machine for the bring-up. Defaults are 0.0.0.0/0 for SSH and for
# account-service (a deliberate testnet posture), neither of which belongs in a shared CI account.
allowed_ssh_cidr    = "89.37.175.125/32"
account_public_cidr = "89.37.175.125/32"
