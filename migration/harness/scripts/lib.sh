#!/usr/bin/env bash
# Shared config and helpers for the migration test harness.
# Sourced by up.sh / upgrade.sh / smoke.sh / down.sh. Host shell may be zsh; these scripts run under
# bash (see shebangs) because they use bash arrays / [[ ]].
#
# Two-version model: v4 and v5 are DIFFERENT Aztec protocol versions (different node images), sharing
# one anvil L1 and one registry. v4 = Aztec 4.3.0, v5 = 5.0.0-nightly.20260528 by default. The shared
# L1 contracts + v4 rollup are deployed by the v4 image; the v5 rollup is added to the same registry by
# the v5 image (`deploy-new-rollup`), and a governance cutover makes it canonical. Each label resolves
# its own image + host npm toolchain (wallet/cli) so a v4 wallet talks to the v4 node and v5 to v5.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE="$ROOT/state"
ADDR="$STATE/addresses.json"
mkdir -p "$STATE"

# Load .env if present (overrides the defaults below).
[[ -f "$ROOT/.env" ]] && set -a && . "$ROOT/.env" && set +a

# --- Per-version images + host npm toolchains (override via .env) ---
AZTEC_IMAGE_V4="${AZTEC_IMAGE_V4:-aztecprotocol/aztec:4.3.0}"
AZTEC_VERSION_V4="${AZTEC_VERSION_V4:-4.3.0}"
AZTEC_IMAGE_V5="${AZTEC_IMAGE_V5:-aztecprotocol/aztec:5.0.0-nightly.20260528}"
AZTEC_VERSION_V5="${AZTEC_VERSION_V5:-5.0.0-nightly.20260528}"

# Toolchain used by the chain driver's RollupCheatCodes. The driver mines one shared anvil; its proven
# / outbox cheats are storage-layout-specific, so it imports version-matched cheat codes per rollup at
# runtime (see driver.mjs). This is only the default home for resolving the driver's base deps.
DRIVER_VERSION="${DRIVER_VERSION:-$AZTEC_VERSION_V5}"

img_for()    { case "$1" in v4) printf '%s' "$AZTEC_IMAGE_V4";;   v5) printf '%s' "$AZTEC_IMAGE_V5";;   *) die "img_for: bad label $1";; esac; }
ver_for()    { case "$1" in v4) printf '%s' "$AZTEC_VERSION_V4";; v5) printf '%s' "$AZTEC_VERSION_V5";; *) die "ver_for: bad label $1";; esac; }
home_for()   { printf '%s' "$HOME/.aztec/versions/$(ver_for "$1")"; }
wallet_for() { printf '%s' "$(home_for "$1")/node_modules/.bin/aztec-wallet"; }
cli_for()    { printf '%s' "$(home_for "$1")/node_modules/.bin/aztec"; }
port_for()   { case "$1" in v4) printf '%s' "$NODE_V4_PORT";; v5) printf '%s' "$NODE_V5_PORT";; *) die "port_for: bad label $1";; esac; }

L1_RPC="${L1_RPC:-http://localhost:8545}"
L1_RPC_IN_CONTAINER="${L1_RPC_IN_CONTAINER:-http://host.docker.internal:8545}"
L1_CHAIN_ID="${L1_CHAIN_ID:-31337}"
ANVIL_PORT="${ANVIL_PORT:-8545}"
NODE_V4_PORT="${NODE_V4_PORT:-8080}"
NODE_V5_PORT="${NODE_V5_PORT:-8081}"

# Anvil account 0 — deployer + sequencer publisher + L1 bridger.
DEPLOYER_KEY="${DEPLOYER_KEY:-0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80}"
DEPLOYER_ADDR="${DEPLOYER_ADDR:-0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266}"

# Committee size 0 => no stake/committee. One slot duration shared by both rollups so the single
# 12s-ahead miner clock serves both sequencers.
TARGET_COMMITTEE_SIZE="${TARGET_COMMITTEE_SIZE:-0}"
AZTEC_SLOT_DURATION="${AZTEC_SLOT_DURATION:-24}"
LEAD_SEC="${LEAD_SEC:-12}"               # miner holds L1 this far ahead of wall (= ethereumSlotDuration)

BRIDGE_AMOUNT="${BRIDGE_AMOUNT:-1000000000000000000000}"  # 1e21 fee juice per smoke run

log()  { printf '\033[1;36m[harness]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[harness]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[harness] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# --- addresses.json helpers ---
jset() { # jset <jq-path-expr> <value>   e.g. jset '.v5.rollup' 0x...
  local expr="$1" val="$2" tmp; tmp="$(mktemp)"
  [[ -f "$ADDR" ]] || echo '{}' > "$ADDR"
  jq --arg v "$val" "$expr=\$v" "$ADDR" > "$tmp" && mv "$tmp" "$ADDR"
}
jget() { jq -r "$1 // empty" "$ADDR" 2>/dev/null; }

cast_send_unlocked() { cast send "$1" "$2" --from "$3" --unlocked --rpc-url "$L1_RPC" --json 2>&1 | jq -r '.status // "0x0"'; }

# --- readiness waiters (no foreground sleep; bounded poll loops) ---
wait_anvil() {
  log "waiting for anvil at $L1_RPC ..."
  for _ in $(seq 1 60); do
    cast chain-id --rpc-url "$L1_RPC" >/dev/null 2>&1 && { log "anvil up"; return 0; }
    sleep 0.5
  done
  die "anvil did not come up"
}
wait_node() { # wait_node <port> <name>
  local port="$1" name="$2"
  log "waiting for $name /status on :$port ..."
  for _ in $(seq 1 240); do
    [[ "$(curl -s -m3 -o /dev/null -w '%{http_code}' "http://localhost:$port/status" 2>/dev/null)" == 200 ]] \
      && { log "$name healthy"; return 0; }
    sleep 1
  done
  die "$name did not become healthy"
}
l2bn() { # l2bn <port>
  curl -s -m8 -X POST "http://localhost:$1" -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"node_getBlockNumber","params":[]}' | jq -r '.result // "?"'
}
rollup_version() { cast call "$1" "getVersion()(uint256)" --rpc-url "$L1_RPC" | awk '{print $1}'; }

# Block until the driver can mine, i.e. wall clock + LEAD_SEC has caught up to the latest L1 block
# timestamp. The rollup deploys warp anvil's clock minutes into the future (genesis slot timing), and
# the driver never rewinds time — it idles until wall catches up. A sequencer cannot produce a block
# during that window, so a smoke that starts inside it would time out waiting for a tip that cannot
# advance yet. wait_l1_caught_up bounds the wait at the worst-case warp.
wait_l1_caught_up() {
  local l1 wall gap
  for _ in $(seq 1 300); do
    l1="$(cast block latest --rpc-url "$L1_RPC" --field timestamp 2>/dev/null || echo 0)"
    wall="$(date +%s)"
    gap=$((l1 - wall - LEAD_SEC))
    [[ "$gap" -le 0 ]] && return 0
    sleep 1
  done
  warn "L1 timestamp still ahead of wall after wait; proceeding anyway"
}

# The Aztec Registry tracks two distinct notions:
#   * REGISTERED — a version present in the `versionToRollup` mapping. `getRollup(version)` resolves it,
#     and a sequencer node refuses to start against a version the registry cannot resolve ("Rollup
#     address is undefined"). Every added rollup stays registered forever.
#   * CANONICAL — `getCanonicalRollup()` returns the rollup at the LAST element of the `versions[]`
#     array. Exactly one version is canonical at a time; only the canonical rollup's portal is
#     permissionlessly freezable (OxidePortal.freeze requires getCanonicalRollup() != ROLLUP).
# `addRollup` does both at once (mapping insert + array push), so it both registers a rollup AND makes
# it canonical. To register v5 (so node-v5 boots) while keeping v4 canonical, register_rollup adds the
# rollup and then set_canonical_rollup points canonical back at the desired rollup.

# Registry storage layout (RegistryStorage $ packed from slot 0, Ownable owner at slot 0):
#   slot 0: Ownable _owner (governance)        slot 1: versionToRollup mapping base
#   slot 2: versions[] length                  slot 3: rewardDistributor
# Dynamic-array elements live at keccak256(slot2) + index. Verified empirically against the deployed
# Registry via `cast storage`.
REGISTRY_VERSIONS_LEN_SLOT='0x0000000000000000000000000000000000000000000000000000000000000002'

# Point the registry's canonical rollup at <rollupAddr> by overwriting the last element of versions[]
# with that rollup's version. The rollup must already be REGISTERED (present in versionToRollup) — this
# only moves the canonical pointer, it does not register. Models the governance cutover: the canonical
# rollup is whatever sits in the final versions[] slot. Idempotent. set_canonical_rollup <rollupAddr>
set_canonical_rollup() {
  local rollup="$1"
  local reg; reg="$(jget '.registry')"
  [[ -n "$reg" ]] || die "registry unknown — deploy first"
  local rollup_ver; rollup_ver="$(rollup_version "$rollup")"
  local resolved; resolved="$(cast call "$reg" 'getRollup(uint256)(address)' "$rollup_ver" --rpc-url "$L1_RPC" 2>/dev/null || echo 0x0)"
  [[ "${resolved,,}" == "${rollup,,}" ]] || die "set_canonical_rollup: $rollup (ver $rollup_ver) is not registered (getRollup=$resolved)"
  local len; len="$(cast call "$reg" 'numberOfVersions()(uint256)' --rpc-url "$L1_RPC" | awk '{print $1}')"
  [[ "$len" -ge 1 ]] || die "set_canonical_rollup: registry has no versions"
  local base last_slot; base="$(cast keccak "$REGISTRY_VERSIONS_LEN_SLOT")"
  last_slot="$(python3 -c "print(hex(int('$base',16)+$len-1))")"
  cast rpc anvil_setStorageAt "$reg" "$last_slot" "$(cast to-uint256 "$rollup_ver")" --rpc-url "$L1_RPC" >/dev/null
  local after; after="$(cast call "$reg" 'getCanonicalRollup()(address)' --rpc-url "$L1_RPC")"
  [[ "${after,,}" == "${rollup,,}" ]] || die "set_canonical_rollup: canonical is $after, expected $rollup"
  log "canonical rollup set to $rollup (ver $rollup_ver, numberOfVersions=$len)"
}

# Register a rollup in the shared registry (so its node can resolve and boot) by impersonating the
# governance contract and calling Registry.addRollup (mirrored on the GSE for staking-set fidelity).
# addRollup also makes the added rollup canonical; callers that want a different canonical rollup follow
# this with set_canonical_rollup. Idempotent: skips the addRollup when the rollup is already registered
# (addRollup reverts on a re-add). register_rollup <rollupAddr>
register_rollup() {
  local rollup="$1"
  local reg gov gse; reg="$(jget '.registry')"; gse="$(jget '.gse')"
  [[ -n "$reg" ]] || die "registry unknown — deploy first"
  local rollup_ver; rollup_ver="$(rollup_version "$rollup")"
  local resolved; resolved="$(cast call "$reg" 'getRollup(uint256)(address)' "$rollup_ver" --rpc-url "$L1_RPC" 2>/dev/null || echo 0x0)"
  if [[ "${resolved,,}" == "${rollup,,}" ]]; then
    log "rollup $rollup already registered (ver $rollup_ver) — skipping addRollup"
    return 0
  fi
  gov="$(cast call "$reg" 'getGovernance()(address)' --rpc-url "$L1_RPC")"
  log "registering rollup $rollup: impersonating governance $gov"
  cast rpc anvil_impersonateAccount "$gov" --rpc-url "$L1_RPC" >/dev/null
  cast rpc anvil_setBalance "$gov" 0xde0b6b3a7640000 --rpc-url "$L1_RPC" >/dev/null
  local st; st="$(cast_send_unlocked "$reg" "$(cast calldata 'addRollup(address)' "$rollup")" "$gov")"
  [[ "$st" == "0x1" ]] || { cast rpc anvil_stopImpersonatingAccount "$gov" --rpc-url "$L1_RPC" >/dev/null 2>&1 || true; die "registry.addRollup($rollup) reverted"; }
  # GSE.addRollup tracks the staking set; unnecessary at committee size 0 but kept for fidelity.
  cast_send_unlocked "$gse" "$(cast calldata 'addRollup(address)' "$rollup")" "$gov" >/dev/null 2>&1 || true
  cast rpc anvil_stopImpersonatingAccount "$gov" --rpc-url "$L1_RPC" >/dev/null
  local after; after="$(cast call "$reg" 'getRollup(uint256)(address)' "$rollup_ver" --rpc-url "$L1_RPC")"
  [[ "${after,,}" == "${rollup,,}" ]] || die "addRollup did not register $rollup (getRollup=$after)"
  log "rollup $rollup registered (ver $rollup_ver, numberOfVersions=$(cast call "$reg" 'numberOfVersions()(uint256)' --rpc-url "$L1_RPC" | awk '{print $1}'))"
}

# Mint fee juice to the L1 bridger via the public FeeAssetHandler faucet (shared L1; deployed once with
# the v4 image). The node does not advertise it, so the wallet's `--mint` cannot find it; we mint here
# and bridge without `--mint`.
mint_fee_juice() {
  local fah; fah="$(jget '.feeAssetHandler')"
  [[ -n "$fah" ]] || die "feeAssetHandler unknown"
  cast send "$fah" "mint(address)" "$DEPLOYER_ADDR" --private-key "$DEPLOYER_KEY" --rpc-url "$L1_RPC" >/dev/null
}

# Start a sequencer node container for a label (v4|v5), pinned to that label's rollup version so it
# keeps serving its own rollup across the governance cutover (a node does not migrate when canonical
# changes). start_node <label>
start_node() {
  local label="$1"
  local name="node-$label"
  local port; port="$(port_for "$label")"
  local reg ver image; reg="$(jget '.registry')"; ver="$(jget ".$label.version")"; image="$(img_for "$label")"
  [[ -n "$reg" ]] || die "registry unknown — deploy first"
  [[ -n "$ver" ]] || die "$label rollup version unknown — deploy first"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --add-host host.docker.internal:host-gateway -p "$port:$port" \
    -e ETHEREUM_HOSTS="$L1_RPC_IN_CONTAINER" -e L1_CHAIN_ID="$L1_CHAIN_ID" \
    -e REGISTRY_CONTRACT_ADDRESS="$reg" -e VALIDATOR_PRIVATE_KEYS="$DEPLOYER_KEY" \
    -e ROLLUP_VERSION="$ver" \
    -e TEST_ACCOUNTS=true -e SPONSORED_FPC=true -e P2P_ENABLED=false \
    -e AZTEC_PORT="$port" -e LOG_LEVEL=info \
    "$image" start --node --sequencer >/dev/null
}

# Rollup liveness check against a label's node, using that label's matching host wallet: deploy one
# sponsored-FPC account and assert an L2 block was produced (sequencer builds + driver proves). This is
# a minimal sanity check that the rollup advances; oxide drives its own deposit/withdraw bridging.
# smoke <label>
smoke() {
  local label="$1"
  local port; port="$(port_for "$label")"
  local n="http://localhost:$port"
  local d="$STATE/wallet-$label"
  local wallet; wallet="$(wallet_for "$label")"
  local spfpc; spfpc="$(jget ".$label.sponsoredFpc")"
  # The deploys warp anvil's clock ahead of wall; wait for the driver to be able to mine again before
  # judging liveness, or the tip cannot advance within the poll window below.
  wait_l1_caught_up
  local bn0; bn0="$(l2bn "$port")"
  "$wallet" -n "$n" -d "$d" import-test-accounts >/dev/null 2>&1 || true
  "$wallet" -n "$n" -d "$d" register-contract "$spfpc" SponsoredFPC >/dev/null 2>&1 || true
  log "[$label] liveness: deploying a sponsored-FPC account (slot=${AZTEC_SLOT_DURATION}s, L2 bn=$bn0)"
  # `|| true`: the wallet can exit non-zero — or time out waiting for inclusion — even though the tx is
  # in the node mempool and lands in a later slot. The real signal that the sequencer built + the driver
  # proved a block is the L2 tip advancing, so submit then poll the tip rather than trust the wallet's
  # own (short, slot-sensitive) confirmation window.
  local out; out="$("$wallet" -n "$n" -d "$d" create-account -a "${label}live-$RANDOM" --payment "method=fpc-sponsored,fpc=$spfpc" 2>&1 || true)"
  local bn1="$bn0"
  for _ in $(seq 1 45); do
    bn1="$(l2bn "$port")"
    [[ "$bn1" =~ ^[0-9]+$ && "$bn0" =~ ^[0-9]+$ && "$bn1" -gt "$bn0" ]] && break
    sleep 2
  done
  if [[ "$bn1" =~ ^[0-9]+$ && "$bn0" =~ ^[0-9]+$ && "$bn1" -gt "$bn0" ]]; then
    log "[$label] SMOKE PASSED — block produced + proven (L2 bn $bn0 -> $bn1)"
  else
    echo "$out" | grep -vE "kv-store|maxReaders" | tail -15
    die "[$label] smoke failed — L2 tip did not advance past $bn0 within ~90s"
  fi
}
