#!/usr/bin/env bash
# Start/stop the chain driver (driver/driver.mjs). The driver is the sole anvil block producer; it
# holds L1 time LEAD_SEC ahead of wall clock, marks pending checkpoints proven, and populates the L1
# Outbox epoch-root for every rollup it is given. The label (v4|v5) resolves the rollup's node RPC URL
# (NODE_URLS, parallel to ROLLUP_ADDRESSES) so the driver can read each epoch's L2->L1 messages and
# write the Outbox. The v4 (4.3.0) and v5 (20260528) rollups share an identical cheat-code storage
# layout (RollupContract.stfStorageSlot = keccak256('aztec.stf.storage'); 1-arg outbox epoch-root
# slot), so a single DRIVER_VERSION toolchain drives both. Restarted with both rollups after the cutover.
#   driver.sh start <label=rollupAddr> [<label=rollupAddr> ...]   # label v4|v5 selects the node URL
#   driver.sh stop
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

PIDF="$STATE/driver.pid"
DRIVER_HOME="$HOME/.aztec/versions/$DRIVER_VERSION"
stop_driver() { [[ -f "$PIDF" ]] && kill "$(cat "$PIDF")" 2>/dev/null || true; rm -f "$PIDF"; }

case "${1:-}" in
  start)
    shift
    [[ $# -ge 1 ]] || die "driver.sh start needs at least one <label=rollupAddr>"
    [[ -d "$DRIVER_HOME/node_modules" ]] || die "driver toolchain missing: $DRIVER_HOME/node_modules (DRIVER_VERSION=$DRIVER_VERSION)"
    stop_driver
    ln -sfn "$DRIVER_HOME/node_modules" "$ROOT/driver/node_modules"
    addrs=()
    nodes=()
    for pair in "$@"; do
      label="${pair%%=*}"
      addr="${pair#*=}"
      [[ "$addr" == 0x* ]] || die "bad driver spec '$pair' (want label=0x...)"
      addrs+=("$addr")
      # Map the label to its node's host RPC URL so the driver can read each epoch's L2->L1 messages
      # and populate the L1 Outbox (insertOutbox). A known label (v4|v5) gets its node URL; anything
      # else gets an empty slot (proven-only, no Outbox).
      case "$label" in
        v4 | v5) nodes+=("http://localhost:$(port_for "$label")") ;;
        *) nodes+=("") ;;
      esac
    done
    joined="$(IFS=,; echo "${addrs[*]}")"
    joined_nodes="$(IFS=,; echo "${nodes[*]}")"
    ROLLUP_ADDRESSES="$joined" NODE_URLS="$joined_nodes" L1_RPC_URL="$L1_RPC" LEAD_SEC="$LEAD_SEC" \
      TICK_MS="${DRIVER_TICK_MS:-300}" LOG_LEVEL=error \
      nohup node "$ROOT/driver/driver.mjs" > "$STATE/driver.log" 2>&1 &
    echo $! > "$PIDF"
    log "driver started (pid $(cat "$PIDF")) [toolchain $DRIVER_VERSION] for: $*"
    ;;
  stop) stop_driver; log "driver stopped" ;;
  *) die "usage: driver.sh start <label=rollupAddr>...|stop" ;;
esac
