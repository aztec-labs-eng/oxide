# Prod env on Ethereum mainnet, us-east-1.
#
# State lives in this account's own bucket (oxide-infra-tfstate-<account_id>),
# key oxide-infra/prod/terraform.tfstate.
#
# Prerequisite for a DEDICATED oxide account: the GitHub OIDC provider
# (token.actions.githubusercontent.com) must exist before bootstrap — this root
# reads it via a data source and aborts if it is absent. Create it once:
#   aws iam create-open-id-connect-provider --profile $AWS_PROFILE \
#     --url https://token.actions.githubusercontent.com \
#     --client-id-list sts.amazonaws.com \
#     --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1
# Skip that if prod shares an account that already provides the provider.

account_id   = "REPLACE_WITH_PROD_ACCOUNT_ID"
env_name     = "prod"
region       = "us-east-1"
ec2_key_name = "oxide-tee-prod" # bootstrap.sh creates the key pair if missing
l1_chain_id  = "1"              # Ethereum mainnet

svc_host_instance_type = "t3.2xlarge"


# ---------- Signing keys (keys/prod.keys.yaml) ----------
#
# Prod is the only env under KMS custody, so these are required here and nowhere else. The plan
# fails with a named error if the first two are unset while the manifest provisions a key.
#
# key_provisioning_role_arn must keep kms:PutKeyPolicy — AWS's lockout safety check requires the
# principal calling it to be able to call it again. key_admin_role_arns is the list of people who
# could make themselves signers, so keep it short.

key_provisioning_role_arn = "" # REPLACE: the SSO Admin role this root is applied as
key_admin_role_arns       = [] # REPLACE: roles permitted to administer signing keys
human_signer_role_arns    = [] # REPLACE: SSO roles allowed to sign; empty means no human path

# organization_id            = "o-xxxxxxxxxx"   # denies kms:Sign outside the org
# grant_retiring_principal_arn = ""             # revoke a grant during an incident without an apply
