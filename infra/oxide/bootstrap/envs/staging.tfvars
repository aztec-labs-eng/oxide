# Staging, on Sepolia. Its account is SHARED with the obsidion wallet's tiers (they run in eu-west-2;
# oxide stays in us-east-1 and every oxide resource name is oxide-prefixed). Account-level
# provisioning — the GitHub OIDC provider, the EBS/S3 baseline — is the obsidion layer's and is never
# managed here.

l1_chain_id = "11155111" # Sepolia

# 30-keys identity inputs, verified against the staging account on 2026-08-23. The Identity Center
# home region is ap-southeast-2 even though Oxide resources run in us-east-1; IAM ARNs are global.
key_provisioning_role_arn = "arn:aws:iam::469938015483:role/aws-reserved/sso.amazonaws.com/ap-southeast-2/AWSReservedSSO_AdministratorAccess_8f35e64f52458178"
key_admin_role_arns       = ["arn:aws:iam::469938015483:role/aws-reserved/sso.amazonaws.com/ap-southeast-2/AWSReservedSSO_AdministratorAccess_8f35e64f52458178"]
human_signer_role_arns    = ["arn:aws:iam::469938015483:role/aws-reserved/sso.amazonaws.com/ap-southeast-2/AWSReservedSSO_AdministratorAccess_8f35e64f52458178"]
key_step_up_mechanism     = "none"
organization_id           = "o-ccp18nu0g2"

# Fleet HTTPS. Both, or neither: an apex with no certificate serves nothing, and a certificate with nowhere
# to point a name at is not a capability. Empty leaves the version on plain HTTP with no Route 53 grant on
# the deploy role. The certificate must cover `*.<apex>` and live in this env's region; the hosted zone is
# looked up from the apex rather than named here.
fleet_certificate_arn = "arn:aws:acm:us-east-1:469938015483:certificate/36cc43b5-d1e4-4aab-a15d-ada36beb2e44"
fleet_domain_name     = "staging.oxide.zk.money"
