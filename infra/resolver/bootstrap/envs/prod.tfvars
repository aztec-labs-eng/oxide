# Prod resolver. Only the resolver runs here — the env profile deploys no ERC-4337 stack and no
# relayer — but the substrate is the same, so the settings are too.

# From the compliance policy; e.g. ["CU", "IR", "KP"].
geo_blocked_countries = []
