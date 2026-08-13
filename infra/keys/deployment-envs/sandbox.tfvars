# Sandbox signing keys. The identity inputs are account-level facts the org owns; every one is a
# placeholder until the sandbox account is enrolled and its Identity Center permission set exists.
# The plan fails loudly (terraform_data.signing_key_inputs) rather than minting a key nobody can
# administer, so filling these in is a prerequisite, not an optional nicety.

deployment_env_name = "sandbox"

key_provisioning_role_arn = "REPLACE_WITH_SANDBOX_PROVISIONING_ROLE_ARN"
key_admin_role_arns       = ["REPLACE_WITH_SANDBOX_KEY_ADMIN_ROLE_ARN"]
organization_id           = "REPLACE_WITH_ORG_ID"

# The account-wide human path, used by any provisioned key that does not name its own human_signers
# — `deployer` is one, so without this it has no grantee at all and the apply fails. Must be an
# Identity Center permission-set role: the human-signer module rejects ordinary role ARNs, because
# the key policy conditions on a session tag that an arbitrary assumable role could forge.
human_signer_role_arns = ["arn:aws:iam::REPLACE_WITH_SANDBOX_ACCOUNT_ID:role/aws-reserved/sso.amazonaws.com/us-east-1/AWSReservedSSO_REPLACE_ME"]
