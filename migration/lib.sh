#!/usr/bin/env bash
# Shared configuration and helpers for the v4→v5 migration orchestrator (run.sh).
#
# The orchestrator drives three trees:
#   - the harness   (migration-test-infra): anvil + both rollups + nodes + chain driver
#   - the v4 worktree (Aztec 4.3.0 deps): deploys + uses v4 oxide
#   - the v5 worktree (Aztec 5.0.0 deps): deploys + uses v5 oxide
# v4 and v5 Aztec deps cannot coexist in one node_modules, so each oxide tree is a separate git
# worktree with its own install — the orchestrator changes directory between them per step.

set -euo pipefail

# ── Tree locations (override via env to relocate) ─────────────────────────────
OXIDE_V4_DIR="${OXIDE_V4_DIR:-$HOME/apps/oxide}"
OXIDE_V5_DIR="${OXIDE_V5_DIR:-$HOME/apps/oxide-v5}"
MIGRATION_DIR="$OXIDE_V4_DIR/migration"
# The harness is vendored in-tree (migration/harness) — a frozen snapshot of just-mitch/migration-test-infra.
# Override HARNESS_DIR to point at an out-of-tree clone instead.
HARNESS_DIR="${HARNESS_DIR:-$MIGRATION_DIR/harness}"

# ── Deploy identity (locked, see the plan's "Identity / substrate") ───────────
ENV_NAME="${ENV_NAME:-dev}"
export AWS_PROFILE="${AWS_PROFILE:-oxide}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"
export AWS_REGION="$AWS_DEFAULT_REGION"
export AWS_PAGER=""

# ── Per-version deploy labels (the shared-env isolation axis) ─────────────────
# The label passed to `deploy/deploy --version` scopes everything namespaced per version in the shared
# AWS account: the /oxide/$ENV_NAME/versions/<label>/* SSM tree, the operator-<label> L2 account, and the
# oxide-tee-$ENV_NAME-<label>-host EC2 instance. Default v4/v5 (no change for existing callers); override
# (e.g. VERSION_LABEL_V4=mitch-v4) so two developers can drive the migration concurrently in one env
# without colliding on that per-version state. These are independent of the harness "slot" (v4/v5): the
# harness is a local single anvil whose addresses.json keys and node ports stay v4/v5 regardless.
VERSION_LABEL_V4="${VERSION_LABEL_V4:-v4}"
VERSION_LABEL_V5="${VERSION_LABEL_V5:-v5}"

# ── Harness node URLs + the genesis SponsoredFPC each node funds drives with ──
NODE_V4_URL="${NODE_V4_URL:-http://localhost:8080}"
NODE_V5_URL="${NODE_V5_URL:-http://localhost:8081}"
L1_RPC="${L1_RPC:-http://localhost:8545}"

# ── L1 accounts used by the usage flows (anvil dev accounts) ──────────────────
# acct0: deployer + default L1 withdraw recipient — also the harness sequencer/driver publisher, so its
# nonce space is contended. acct5: the non-owner freeze EOA (permissionless). acct1: the drain refund
# sender — a dedicated EOA so the five back-to-back refund txs never share acct0's nonce space with the
# sequencer (a shared-nonce race silently drops a refund tx mid-drain, leaving escrow unreconciled).
# acct8/acct9: the per-version relayer signers passed to `deploy/deploy seed --relayer-key` — one per
# version because the two relayers run concurrently and sharing a signer would race on nonces. Anvil
# genesis prefunds them, so the "fund the published relayerAddress" step is already satisfied.
ANVIL_ACCT0="${ANVIL_ACCT0:-0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266}"
FREEZE_EOA_KEY="${FREEZE_EOA_KEY:-0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba}"
DRAIN_EOA_KEY="${DRAIN_EOA_KEY:-0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d}"
RELAYER_KEY_V4="${RELAYER_KEY_V4:-0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97}"
RELAYER_KEY_V5="${RELAYER_KEY_V5:-0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6}"

# ── SponsoredFPC, by role ──────────────────────────────────────────────────────
# Two distinct addresses are in play per version:
#   - the SEED FPC: oxide's own pinned SponsoredFPC the deploy publishes + funds and binds the portal
#     to (v4 = the v4.2.0 pin; v5 = the 20260528-recompiled pin). Passed to `deploy/deploy seed`.
#   - the FILLER PAYER: the rollup's genesis SponsoredFPC, which is prefunded and pays for the
#     throwaway deploys the L2 block-driver/filler submits. Read from the harness `state/addresses.json`.
SEED_FPC_V4="${SEED_FPC_V4:-0x254082b62f9108d044b8998f212bb145619d91bfcd049461d74babb840181257}"
SEED_FPC_V5="${SEED_FPC_V5:-0x1a983c88b348d2e4505e78d41c022cebb82f7bcf70d072f8ea497a16614ea280}"
HARNESS_STATE="${HARNESS_STATE:-$HARNESS_DIR/state/addresses.json}"
filler_payer() { jq -r ".$1.sponsoredFpc" "$HARNESS_STATE"; }
# The local rollup's FeeAssetHandler (bridges fee juice when funding the pinned FPC). The node does not
# surface it, so the deploy reads it from the harness state the same place the filler payer comes from.
fee_asset_handler() { jq -r '.feeAssetHandler' "$HARNESS_STATE"; }
# Floor for the funded FPC's fee-juice balance, so a re-run short-circuits instead of re-bridging.
MIN_FEE_JUICE="${MIN_FEE_JUICE:-1000000000}"

# ── Shared L1 (version-independent oxide contracts on the harness anvil) ───────
# Every version's portal binds one CertManager + NitroValidator (AWS Nitro attestation root) and one
# bridge underlying ERC20. The harness `make up` brings a fresh anvil with only the rollups, so this
# trio must be (re)deployed on it and its addresses published to /oxide/$ENV_NAME/l1/* before any
# per-version deploy — otherwise the portal binds codeless addresses and verifyTeeCACert reverts. The
# deploy itself is the infra shared-l1 script in its local-anvil mode (see deploy_shared_l1).
SHARED_L1_SCRIPT="${SHARED_L1_SCRIPT:-$OXIDE_V4_DIR/infra/scripts/shared-l1.sh}"
SSM_L1_PREFIX="/oxide/$ENV_NAME/l1"

# Aztec-bundled forge for any cast/forge the orchestrator shells out to.
export PATH="$HOME/.aztec/current/internal-bin:$PATH"

# The v4-era (Aztec 4.3.0) oxide noir builds must compile with the nargo whose ACIR wire
# format bb 4.3.0 can transpile. The aztec-versions/4.3.0 aztec-nargo resolves to a newer nargo whose
# bytecode bb 4.3.0 rejects ("error converting into field Circuit::current_witness_index"), so pin the
# matching standalone nargo. Override NARGO_V4 to relocate it.
NARGO_V4="${NARGO_V4:-$HOME/bin/nargo}"

# The shared-l1 contract build shells out to `aztec compile`, which transpiles the nargo ACIR
# with the bb bundled in whatever `aztec` CLI it resolves. yarn-project pins no @aztec/aztec,
# so the build falls back to the ambient toolchain `aztec` — which is the v5 (current) one, whose bb
# rejects NARGO_V4's 4.3.0 ACIR. Pin the 4.3.0 aztec CLI so its bb matches NARGO_V4. Override to relocate.
AZTEC_V4="${AZTEC_V4:-$HOME/.aztec/versions/4.3.0/node_modules/.bin/aztec}"

# ── Logging ───────────────────────────────────────────────────────────────────
log()  { printf '\033[36m[migrate %s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
step() { printf '\n\033[1;35m══════ STEP %s ══════\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m[migrate FAIL]\033[0m %s\n' "$*" >&2; exit 1; }

# Run a command in a tree, echoing it first (fail-fast inherits from `set -e`).
run_in() {
  local dir="$1"; shift
  log "($dir) $*"
  ( cd "$dir" && "$@" )
}

# ── AWS preflight: surface an expired SSO session as a HALT, not a mid-run crash.
require_aws() {
  if ! aws sts get-caller-identity >/dev/null 2>&1; then
    die "AWS creds unavailable — run 'aws sso login --profile $AWS_PROFILE' (HALT: interactive)."
  fi
  log "AWS ok: $(aws sts get-caller-identity --query Account --output text)"
}

# ── Deploy the shared-L1 trio on the harness anvil + publish its addresses to SSM ─
# Delegates to the infra shared-l1 deployer in its local-anvil mode (--no-verify + the L1_RPC
# override): it builds the CertManager / NitroValidator / bridge-ERC20 trio, broadcasts from the
# bridge-deployer key (imported into an ephemeral keystore so it never hits argv), and publishes
# /oxide/$ENV_NAME/l1/* — the same code path the real-chain CI deploy runs, minus the Etherscan verify
# the local anvil can't serve. Idempotent against the live anvil: if all three handles are set AND
# already carry code on this anvil it is a no-op; a fresh `make up` leaves them set but codeless, so
# shared_l1_live (not the upstream's SSM-presence gate) is the real liveness check and `--force` takes
# the upstream past its own gate. Pass SHARED_L1_FORCE=1 to redeploy even when the handles are live.
deploy_shared_l1() {
  local rpc="${L1_RPC}" chain_id
  chain_id="$(cast chain-id --rpc-url "$rpc")" || die "anvil not reachable at $rpc (run harness-up first)."

  if [[ "${SHARED_L1_FORCE:-0}" != "1" ]] && shared_l1_live "$rpc"; then
    log "shared L1 already live on anvil (chain $chain_id) — skipping redeploy (SHARED_L1_FORCE=1 to override)"
    return 0
  fi

  log "deploying shared L1 to anvil (chain $chain_id) via infra/scripts/shared-l1.sh (local mode)"
  # The v4 build pins @aztec 4.3.0 (resolver_circuit's Nargo.toml + bb.js), so building its
  # ResolverVerifier vk needs the 4.3.0-matched nargo + the 4.3.0 aztec CLI (whose bundled bb transpiles
  # the contract). Both are the same pins deploy-v4 relies on for the v4 oxide build.
  run_in "$OXIDE_V4_DIR" \
    env ENV_NAME="$ENV_NAME" L1_RPC="$rpc" NARGO="$NARGO_V4" AZTEC="$AZTEC_V4" \
      "$SHARED_L1_SCRIPT" --no-verify --force --yes
  log "shared L1 deployed + seeded under $SSM_L1_PREFIX (test-token-address, cert-manager, nitro-validator)"
}

# True iff all three /oxide/$ENV_NAME/l1/* handles are set and carry code on the given anvil RPC.
shared_l1_live() {
  local rpc="$1" name addr code
  for name in test-token-address cert-manager nitro-validator; do
    addr="$(aws ssm get-parameter --name "$SSM_L1_PREFIX/$name" --query Parameter.Value --output text 2>/dev/null || true)"
    [[ -n "$addr" && "$addr" != "None" ]] || return 1
    code="$(cast code "$addr" --rpc-url "$rpc" 2>/dev/null || echo 0x)"
    [[ "$code" != "0x" && -n "$code" ]] || return 1
  done
  return 0
}

# ── Drop a version's stale deploy-output SSM handles when the substrate is fresh ──
# The per-version deploy steps are idempotent on SSM *presence*, not on whether the address still
# carries code on the live anvil. A prior run's /oxide/$ENV_NAME/versions/<v>/{portal,l2-token,…}
# survive `make up`, but their addresses are codeless on the fresh anvil — so 01-l1/02-l2 short-circuit
# ("already deployed") and 04-register then dies with "L2 token instance not registered". The portal is
# the L1 anchor for the whole version, so if its SSM address is unset or codeless on this anvil the
# version's deploy outputs are all stale: clear them (keeping only the seed inputs aztec-node-url /
# rollup-version / sponsored-fpc-address) so `deploy/deploy` rebuilds the version from scratch. This is
# the "SSM was cleared" clean-rebuild precondition the clear_local_operator path already assumes.
# Idempotent + safe on a warm correct state: a no-op when the portal address still carries code.
reset_stale_version_ssm() {
  local version="$1" repo="$2"
  local names portal_param portal code p
  local -a namearr
  # Full SSM param names a `--complete` teardown clears — both the version-path layout and the key set
  # come from the deploy code's own authority (state.ts via version_ssm.mjs), so a path or key added
  # there can't be torn down but left stale here. Fail loud rather than silently skip the reset.
  if ! names="$(node "$MIGRATION_DIR/version_ssm.mjs" "$repo" "$ENV_NAME" "$version")"; then
    log "ERROR: could not derive the teardown param set from $repo — refusing to leave stale SSM in place"
    return 1
  fi
  read -ra namearr <<<"$names"
  # The portal is the L1 anchor for the whole version; find its full param name for the codeless check.
  portal_param=""
  for p in "${namearr[@]}"; do [[ "$p" == */portal ]] && portal_param="$p"; done
  portal="$(aws ssm get-parameter --name "$portal_param" --query Parameter.Value --output text 2>/dev/null || true)"
  if [[ -n "$portal" && "$portal" != "None" ]]; then
    code="$(cast code "$portal" --rpc-url "$L1_RPC" 2>/dev/null || echo 0x)"
    [[ "$code" != "0x" && -n "$code" ]] && return 0   # portal live on this anvil → keep current state
  fi
  log "resetting stale $version deploy-output SSM (portal '$portal' absent/codeless on $L1_RPC) for a clean redeploy"
  for p in "${namearr[@]}"; do
    aws ssm delete-parameter --name "$p" >/dev/null 2>&1 || true
  done
}

# ── Drop a version's local L2 operator account so a deploy seeds a fresh one ───
# The deploy's 04-register (ensure_l2_account) refuses to run when a local
# `.accounts/operator-<version>.json` exists but the version's SSM operator key is empty: a local
# file with no SSM backing is, by definition, a stale account from a prior run, and minting a fresh
# operator over it without warning would silently orphan deploy state. A clean rebuild legitimately
# reaches exactly that state — the rollup is fresh and SSM was cleared — so the local file must be
# removed first. `.accounts` is anchored to the deploy code's own worktree, so this deletes the file
# in the same tree the version's `deploy/deploy` reads it from. Other worktrees' operators are left
# untouched. Idempotent: a no-op when the file is already absent.
clear_local_operator() {
  local repo="$1" version="$2"
  local f="$repo/yarn-project/scripts/.accounts/operator-$version.json"
  if [[ -f "$f" ]]; then
    rm -f "$f"
    log "cleared stale local operator $f (deploy will mint + pin a fresh one)"
  fi
}

# ── Regenerate yarn-project/scripts/.env for a given worktree+version from SSM ─
dump_env() {
  local repo="$1" version="$2"
  log "dumping .env for $repo (version $version) from /oxide/$ENV_NAME SSM handles"
  node "$MIGRATION_DIR/dump_env.mjs" "$ENV_NAME" "$version" "$repo"
}

# ── Publish + fund a version's pinned SponsoredFPC on its node ─────────────────
# The deploy binds the portal to oxide's pinned SponsoredFPC, but the node only carries the rollup's
# genesis FPC; the pinned one must be publicly deployed (so `node.getContract` resolves it) and funded
# with fee juice before the deploy's setup can use it. The pinned FPC's universal-deploy salt is baked
# into each tree's deploy code (v4 = salt 0, v5 = salt 1), so it is not passed here.
#
# Both scripts are idempotent: publish short-circuits if the pinned class is already on-chain, and fund
# short-circuits once the balance is at/above MIN_FEE_JUICE — so re-running this step is safe. The payer
# (the throwaway publish/claim txs' sponsor) and the fee-asset handler come from the harness state (keyed
# by the local <slot>), while `.env` is regenerated from the deploy <label>'s SSM and supplies
# ETHEREUM_HOST + the L1 funder key the fund step bridges with.
#   publish_and_fund_fpc <repo> <slot> <label> <node_url> <pinned_fpc> [extra env KEY=VAL ...]
publish_and_fund_fpc() {
  local repo="$1" slot="$2" label="$3" node_url="$4" pinned="$5"; shift 5
  local payer handler
  payer="$(filler_payer "$slot")"
  handler="$(fee_asset_handler)"
  dump_env "$repo" "$label"
  log "publishing + funding pinned SponsoredFPC $pinned on $node_url (payer $payer)"
  ( cd "$repo/yarn-project/scripts" &&
    yarn build &&
    env "$@" AZTEC_NODE_URL="$node_url" PINNED_SPONSORED_FPC="$pinned" PAYER_SPONSORED_FPC="$payer" \
      node dest/deploy/publish_sponsored_fpc.js &&
    env "$@" AZTEC_NODE_URL="$node_url" PINNED_SPONSORED_FPC="$pinned" PAYER_SPONSORED_FPC="$payer" \
      ETHEREUM_HOST="$L1_RPC" FEE_ASSET_HANDLER="$handler" MIN_FEE_JUICE="$MIN_FEE_JUICE" \
      node dest/deploy/fund_sponsored_fpc.js )
  log "pinned SponsoredFPC $pinned published + funded"
}

# ── Drive N filler L2 blocks on a node so L1→L2 messages ripen during a wait ───
# Pass the payer SponsoredFPC the node funds throwaway deploys with. The driver runs from the committed
# helpers/ source, not the build output: ops steps rebuild via `yarn build` (which wipes and repopulates
# dest/), so a dest/ driver would vanish out from under a concurrent filler. helpers/ and dest/ both sit
# one level under yarn-project/scripts, so node resolves the @aztec/* package subpaths identically.
drive_l2() {
  local repo="$1" node_url="$2" payer="$3" n="${4:-4}"
  ( cd "$repo/yarn-project/scripts" &&
    AZTEC_NODE_URL="$node_url" PAYER_SPONSORED_FPC="$payer" N="$n" node helpers/_drive_l2.mjs )
}

# Committed driver the filler/drive_l2 spawn (relative to yarn-project/scripts). The filler runs from
# helpers/ rather than the build output so a concurrent `yarn build` (which wipes dest/) can't delete
# the driver out from under a running loop. sweep_stray_fillers matches strays against this exact path.
DRIVE_L2_SCRIPT="helpers/_drive_l2.mjs"

# Start a background filler loop driving L2 blocks; records the loop's pid in FILLER_PID. The loop runs
# under setsid so it and the `node` driver it spawns share a fresh process group whose id equals the
# loop pid — stop_filler then signals the whole group, so the node child can't be orphaned. Used only
# during deposit/withdraw waits — never left running across an unprocessed-deposit residual (the inbox
# leaf must stay unabsorbed).
FILLER_PID=""
start_filler() {
  local repo="$1" node_url="$2" payer="$3"
  log "starting filler loop on $node_url (payer $payer)"
  setsid bash -c '
    cd "$1/yarn-project/scripts" || exit 1
    while true; do
      AZTEC_NODE_URL="$2" PAYER_SPONSORED_FPC="$3" N=4 node "$4" || true
    done
  ' filler "$repo" "$node_url" "$payer" "$DRIVE_L2_SCRIPT" &
  FILLER_PID=$!
  log "filler pid $FILLER_PID"
}

# Stop the running filler. Idempotent: a no-op when none is running, and safe to call twice (the EXIT
# trap may fire after an explicit stop). Signals the loop's whole process group so the `node` driver
# child dies with the loop instead of reparenting to init.
stop_filler() {
  [[ -n "$FILLER_PID" ]] || return 0
  local pid="$FILLER_PID"
  FILLER_PID=""
  log "stopping filler pid $pid (process group)"
  kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

# Kill filler loops orphaned by a previously-aborted run (reparented to init, surviving the operator's
# harness reset) before a fresh run brings the node up — a stray loop keeps driving L2 blocks and its
# tx activity collides with the new run's L1 deployer nonce. Strays are matched by the exact driver
# script path and killed by pid, never by a command-line pattern that could match this orchestrator.
sweep_stray_fillers() {
  local pids
  pids="$(pgrep -f "node .*$DRIVE_L2_SCRIPT" 2>/dev/null || true)"
  [[ -n "$pids" ]] || return 0
  log "sweeping stray filler driver(s) from a prior run: $(tr '\n' ' ' <<<"$pids")"
  local pid pgid
  while read -r pid; do
    [[ -n "$pid" ]] || continue
    # Kill the stray's whole process group so its parent loop dies with it; fall back to the pid.
    pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
    if [[ -n "$pgid" ]]; then
      kill -- "-$pgid" 2>/dev/null || true
    fi
    kill "$pid" 2>/dev/null || true
  done <<<"$pids"
}

# yarn workspace shorthand for the ops/deploy package scripts.
ops() { yarn workspace @oxide/scripts "$@"; }
