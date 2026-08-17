# Prod, on Ethereum mainnet. The GitHub OIDC provider must exist before the first apply; see the
# prerequisites in ../README.md.

l1_chain_id = "1" # Ethereum mainnet


# Always-on per-task router metrics; dev/staging toggle this by hand around load tests.
tee_fleet_container_insights = true

# From the compliance policy. The Web ACL is created empty by the bootstrap and attached to every version's
# ALB, so this list is what makes the block reach the fleet.
geo_blocked_countries = [
  "IR", # Iran
  "KP", # North Korea
  "CU", # Cuba
  "MM", # Myanmar
  "MT", # Malta
  "GB", # Great Britain
]

# Fleet HTTPS. Both, or neither: an apex with no certificate serves nothing, and a certificate with nowhere
# to point a name at is not a capability. Empty leaves the version on plain HTTP with no Route 53 grant on
# the deploy role. The certificate must cover `*.<apex>` and live in this env's region; the hosted zone is
# looked up from the apex rather than named here.
fleet_certificate_arn = ""
fleet_domain_name     = ""
