# Prod, on Ethereum mainnet. The GitHub OIDC provider must exist before the first apply; see the
# prerequisites in ../README.md.

l1_chain_id = "1" # Ethereum mainnet


# Always-on per-task router metrics; dev/staging toggle this by hand around load tests.
tee_fleet_container_insights = true
