# Staging, on Sepolia. Its account is SHARED with the obsidion wallet's tiers (they run in eu-west-2;
# oxide stays in us-east-1 and every oxide resource name is oxide-prefixed). Account-level
# provisioning — the GitHub OIDC provider, the EBS/S3 baseline — is the obsidion layer's and is never
# managed here.

l1_chain_id = "11155111" # Sepolia

# Fleet HTTPS. All three or none: a certificate with nowhere to point a name at is not a capability, and
# empty leaves the version on plain HTTP with no Route 53 grant on the deploy role. Fill these from the
# account's DNS root — the wildcard certificate must be in this env's region.
fleet_certificate_arn = ""
fleet_hosted_zone_id  = ""
fleet_domain_name     = ""
