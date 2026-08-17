# Prod, on Ethereum mainnet. The GitHub OIDC provider must exist before the first apply; see the
# prerequisites in ../README.md.

l1_chain_id = "1" # Ethereum mainnet


# Always-on per-task router metrics; dev/staging toggle this by hand around load tests.
tee_fleet_container_insights = true

# Fleet HTTPS. All three or none: a certificate with nowhere to point a name at is not a capability, and
# empty leaves the version on plain HTTP with no Route 53 grant on the deploy role. Fill these from the
# account's DNS root — the wildcard certificate must be in this env's region.
fleet_certificate_arn = ""
fleet_hosted_zone_id  = ""
fleet_domain_name     = ""
