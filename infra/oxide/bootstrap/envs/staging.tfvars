# Staging, on Sepolia. Its account is SHARED with the obsidion wallet's tiers (they run in eu-west-2;
# oxide stays in us-east-1 and every oxide resource name is oxide-prefixed). Account-level
# provisioning — the GitHub OIDC provider, the EBS/S3 baseline — is the obsidion layer's and is never
# managed here.

l1_chain_id = "11155111" # Sepolia

# Fleet HTTPS. Both, or neither: an apex with no certificate serves nothing, and a certificate with nowhere
# to point a name at is not a capability. Empty leaves the version on plain HTTP with no Route 53 grant on
# the deploy role. The certificate must cover `*.<apex>` and live in this env's region; the hosted zone is
# looked up from the apex rather than named here.
fleet_certificate_arn = ""
fleet_domain_name     = ""
