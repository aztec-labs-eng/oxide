#!/usr/bin/env bash
# `make upgrade`: the governance cutover. After `make up` v5 is registered but v4 is still the canonical
# rollup; this flips canonical to v5 (demoting v4), then proves both rollups and smokes v5. Once v4 is
# non-canonical its portal is permissionlessly freezable (OxidePortal.freeze requires
# getCanonicalRollup() != ROLLUP), which is what the migration's freeze-gating depends on. node-v4 keeps
# serving the v4 rollup throughout (a node is pinned to its rollup version at boot). Idempotent: a
# second run is a no-op flip (v5 already canonical).
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

REGISTRY="$(jget '.registry')"; V4="$(jget '.v4.rollup')"; V5="$(jget '.v5.rollup')"
[[ -n "$REGISTRY" && -n "$V4" && -n "$V5" ]] || die "missing addresses — run 'make up' first"

log "canonical before: $(cast call "$REGISTRY" 'getCanonicalRollup()(address)' --rpc-url "$L1_RPC")"
# v5 was registered by `make up`; the cutover only moves the canonical pointer to it. If upgrade is run
# standalone against a registry where v5 was never added, register it first.
register_rollup "$V5"
set_canonical_rollup "$V5"
CANON_AFTER="$(cast call "$REGISTRY" 'getCanonicalRollup()(address)' --rpc-url "$L1_RPC")"
[[ "${CANON_AFTER,,}" == "${V5,,}" ]] || die "cutover failed: canonical is $CANON_AFTER, expected $V5"
log "canonical after:  $CANON_AFTER"

# Driver proves both rollups (v4 stays live for refunds/exit; v5 is canonical). Only (re)boot node-v5 if
# it is not already serving — `make up` leaves it healthy, and a needless restart forces a cold reboot
# (CRS fetch + full archiver resync) that can exceed the readiness budget. Run standalone with node-v5
# down, this brings it up.
"$ROOT/scripts/driver.sh" start "v4=$V4" "v5=$V5"
if [[ "$(curl -s -m3 -o /dev/null -w '%{http_code}' "http://localhost:$NODE_V5_PORT/status" 2>/dev/null)" != 200 ]]; then
  start_node v5
  wait_node "$NODE_V5_PORT" node-v5
else
  log "node-v5 already serving on :$NODE_V5_PORT — keeping it (no cold restart)"
fi
smoke v5

log "================================================================"
log "UPGRADE complete. v5 is canonical; v4 is NON-canonical (its portal is now permissionlessly freezable)."
log "  v4 (node :$NODE_V4_PORT) serving rollup $V4"
log "  v5 (node :$NODE_V5_PORT) serving rollup $V5  (canonical)"
log "================================================================"
