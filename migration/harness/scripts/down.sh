#!/usr/bin/env bash
# `make down`: stop the sequencers, the chain driver, and anvil. With `--clean`, also wipe generated
# state (addresses, wallet DBs, logs) for a fully fresh next run.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

log "stopping sequencers"
docker rm -f node-v4 node-v5 >/dev/null 2>&1 || true

log "stopping driver"
"$ROOT/scripts/driver.sh" stop || true

log "stopping anvil"
if [[ -f "$STATE/anvil.pid" ]]; then kill "$(cat "$STATE/anvil.pid")" 2>/dev/null || true; rm -f "$STATE/anvil.pid"; fi
# Free the port in case anvil was started outside this harness (don't use pkill -f: it matches this shell).
fuser -k "${ANVIL_PORT}/tcp" >/dev/null 2>&1 || true

if [[ "${1:-}" == "--clean" ]]; then
  log "cleaning generated state"
  rm -f "$STATE"/addresses.json "$STATE"/*.log "$STATE"/*.pid 2>/dev/null || true
  rm -rf "$STATE"/wallet-* 2>/dev/null || true
fi
log "down complete"
