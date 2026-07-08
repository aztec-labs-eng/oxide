#!/usr/bin/env bash
# v4→v5 oxide migration: one reproducible end-to-end orchestrator.
#
# Drives the full sequence the migration proves, from a clean state to teardown:
#   1  harness up        anvil + 4.3.0 shared/v4 rollup + 20260528 v5 rollup + nodes + driver
#                        (v4 canonical, v5 deployed-but-not-canonical, NO cutover yet)
#   2  shared-l1         deploy the version-independent oxide L1 trio (CertManager + NitroValidator +
#                        bridge ERC20) on the fresh anvil and seed /oxide/<env>/l1/*; the per-version
#                        portals bind these, so they must exist before deploy-v4 (idempotent)
#   3  deploy-v4         deploy v4 oxide (real Nitro EC2) from the v4 worktree: seed + publish/fund
#                        the pinned SponsoredFPC + 01→07
#   4  use-v4            deposit→claim→transfer→withdraw→L1 finalize; leave the 4 refund residuals
#   5  deploy-v5         deploy v5 oxide (real Nitro EC2) from the v5 worktree: seed + publish/fund
#                        the pinned SponsoredFPC + 01→07
#   6  upgrade           governance cutover ⇒ v5 canonical, v4 non-canonical
#   7  freeze-v4         permissionless freeze of v4 (non-owner EOA; succeeds because non-canonical)
#   8  drain-v4          exit all 4 v4 refund categories; reconcile L1 ERC20 to "all back on L1"
#   9  use-v5            deposit→transfer→withdraw→L1 finalize on v5
#  10  teardown          terminate BOTH EC2 hosts (v4 + v5)
#
# Steps run in order, one at a time. v4 and v5 sign their anvil L1 txs from the same deployer EOA (anvil
# acct0), so deploying them serially is what keeps the two deploys off each other's nonce.
#
# v4 and v5 Aztec deps cannot share one node_modules, so v4 oxide is deployed/used from the v4
# worktree and v5 oxide from the v5 worktree (R4). The harness and AWS env are shared.
#
# Usage:
#   migration/run.sh                 # run steps 1..9 (teardown is opt-in; see below)
#   migration/run.sh --from deploy-v5  # resume at a step (steps before it must already be green)
#   migration/run.sh --only freeze-v4  # run a single step
#   migration/run.sh --to use-v4       # run up to and including a step
#   migration/run.sh --teardown        # include step 10 (terminate both EC2 hosts) at the end
#   migration/run.sh --dry-run         # print the selected step plan without running anything
#   migration/run.sh --steps           # list the step names and exit
#
# Isolation in a shared env: VERSION_LABEL_V4 / VERSION_LABEL_V5 (default v4/v5) rename the per-version
# deploy state — SSM /oxide/$ENV_NAME/versions/<label>/*, the operator-<label> L2 account, and the
# oxide-tee-$ENV_NAME-<label>-host EC2 instance — so two developers can run concurrently in one env
# without colliding. The harness (a local single anvil) is unaffected and keeps its v4/v5 slots.
#   VERSION_LABEL_V4=mitch-v4 VERSION_LABEL_V5=mitch-v5 migration/run.sh --teardown
#
# Each step is fail-fast: a non-zero exit aborts the run. Steps are idempotent/resumable where the
# underlying tooling is (harness `up` is idempotent; `deploy/deploy` supports `--from <step>`).

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

# AWS endpoints resolve through the local DNS resolver; a transient lookup/connection blip
# (getaddrinfo EAI_AGAIN, "Could not connect to the endpoint URL") on a single call would
# otherwise abort the whole run. Make every AWS CLI + SDK child retry transient failures.
export AWS_RETRY_MODE="${AWS_RETRY_MODE:-adaptive}"
export AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-10}"

# Reap the filler loop on ANY exit — normal completion, a fail-fast `set -e` death, or an INT/TERM
# signal. Otherwise its `node` driver survives to init, drives stray L2 blocks, and collides with the
# next run's L1 deployer nonce. Idempotent: composes with the explicit stop_filler at the end of each step.
trap stop_filler EXIT INT TERM

STEPS=(harness-up shared-l1 deploy-v4 use-v4 deploy-v5 upgrade freeze-v4 drain-v4 use-v5 teardown)

FROM=""; TO=""; ONLY=""; WITH_TEARDOWN=0; DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)     FROM="$2"; shift 2;;
    --to)       TO="$2"; shift 2;;
    --only)     ONLY="$2"; shift 2;;
    --teardown) WITH_TEARDOWN=1; shift;;
    --dry-run)  DRY_RUN=1; shift;;
    --steps)    printf '%s\n' "${STEPS[@]}"; exit 0;;
    -h|--help)  sed -n '2,34p' "$0"; exit 0;;
    *)          die "unknown arg: $1";;
  esac
done

# ── Residuals: the 4 refund categories left by use-v4, drained by drain-v4 ────
RESIDUALS_DIR="$OXIDE_V4_DIR/residuals-v4"
# L1 recipients for each drain (anvil dev accounts; distinct so reconciliation is unambiguous).
R_FROZEN_NOTES="${R_FROZEN_NOTES:-0x976EA74026E726554dB657fA54763abd0C3a0aa9}"   # acct6
R_FROZEN_DEPOSIT="${R_FROZEN_DEPOSIT:-0x14dC79964da2C08b23698B3D3cc7Ca32193d9955}" # acct7
R_UNPROCESSED="${R_UNPROCESSED:-0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f}"      # acct8
# in-flight-withdrawal already has its L1 recipient baked in the residual JSON (refund-published).

# ── Step implementations ──────────────────────────────────────────────────────

do_harness_up() {
  step "1  harness up (anvil + v4/v5 rollups + nodes + driver; v4 canonical, NO cutover)"
  # Clear any filler loop a previously-aborted run leaked to init before the fresh node comes up, so a
  # stray can never drive stray L2 blocks against this run's freshly-`make up`'d node.
  sweep_stray_fillers
  run_in "$HARNESS_DIR" make up
  log "harness up: v4 canonical, v5 deployed-not-canonical"
}

do_shared_l1() {
  step "2  shared L1 on anvil (CertManager + NitroValidator + bridge ERC20) ⇒ seed /oxide/$ENV_NAME/l1/*"
  require_aws
  # A fresh `make up` anvil carries only the rollups; the version-independent oxide L1 trio the portals
  # bind must be redeployed on it (and republished to SSM) before deploy-v4, or the portal binds
  # codeless addresses and 04-register's verifyTeeCACert reverts. Idempotent: a no-op if the seeded
  # addresses already carry code on the live anvil.
  deploy_shared_l1
  log "shared L1 live on anvil; /oxide/$ENV_NAME/l1/{test-token-address,cert-manager,nitro-validator} seeded"
}

# Deploy one oxide version end-to-end on its worktree: seed → publish + fund the pinned SponsoredFPC →
# full deploy (01→07). Two version identifiers are in play: <slot> is the local harness rollup (v4/v5),
# which keys the harness addresses.json + node; <label> is the deploy/SSM/EC2 version label that names
# the per-version state in the shared AWS account. They are equal by default and diverge only when a
# developer overrides VERSION_LABEL_V*. Trailing `KEY=VAL` args become an env prefix on the seed + deploy
# invocations; v4 uses it to pin the 4.3.0 nargo/bb toolchain its build needs, v5 builds with the current
# toolchain and passes none. The two versions deploy serially (never concurrently) so they don't collide
# on the shared deployer's anvil nonce.
deploy_version() {
  local dir="$1" slot="$2" label="$3" node_url="$4" seed_fpc="$5" relayer_key="$6"; shift 6
  require_aws
  # On a freshly-`make up`'d anvil a prior run's per-version deploy outputs (portal, l2-token, …) are
  # codeless; left in SSM they make 01-l1/02-l2 short-circuit and 04-register fail. Drop them when the
  # portal isn't live on this anvil so the deploy rebuilds the version cleanly (no-op on a warm state).
  reset_stale_version_ssm "$label" "$dir"
  # A prior run's operator account survives in this worktree's `.accounts/`; on a fresh anvil + cleared
  # SSM, 04-register refuses to mint over it. Drop it so the deploy seeds + pins a fresh operator.
  clear_local_operator "$dir" "$label"
  local rollup; rollup="$(jq -r ".$slot.version" "$HARNESS_STATE")"
  # Seed binds the portal to oxide's pinned SponsoredFPC (published + funded below), not the rollup's
  # genesis FPC. The relayer key is the version's dedicated anvil-prefunded signer (see lib.sh);
  # re-seeding the same key on a warm state is a no-op.
  run_in "$dir" env "$@" deploy/deploy seed --env "$ENV_NAME" --version "$label" \
    --aztec-node-url "$node_url" --sponsored-fpc "$seed_fpc" --rollup-version "$rollup" \
    --relayer-key "$relayer_key"
  # The node only carries the rollup's genesis FPC; publish + fund oxide's pinned FPC so the deploy's
  # setup can resolve and use it. Idempotent (publish short-circuits if on-chain, fund has a floor).
  publish_and_fund_fpc "$dir" "$slot" "$label" "$node_url" "$seed_fpc"
  run_in "$dir" env "$@" deploy/deploy --env "$ENV_NAME" --version "$label" --yes
}

do_deploy_v4() {
  step "3  deploy v4 oxide (label $VERSION_LABEL_V4, real Nitro EC2) from $OXIDE_V4_DIR"
  # v4's build needs the 4.3.0 nargo/bb pair (NARGO_V4); pin it via the env prefix. PATH gives the
  # 4.3.0-bundled forge/cast for the deploy itself.
  deploy_version "$OXIDE_V4_DIR" v4 "$VERSION_LABEL_V4" "$NODE_V4_URL" "$SEED_FPC_V4" "$RELAYER_KEY_V4" \
    NARGO="$NARGO_V4" \
    PATH="$HOME/.aztec/versions/4.3.0/internal-bin:$PATH"
  log "v4 oxide deployed: 01→07 green, portal renounced (permissionless-freeze armed)"
}

do_use_v4() {
  step "4  use v4 oxide: deposit→claim→transfer→withdraw→L1 finalize; leave 4 refund residuals"
  dump_env "$OXIDE_V4_DIR" "$VERSION_LABEL_V4"
  local sc="$OXIDE_V4_DIR/yarn-project/scripts"
  local payer; payer="$(filler_payer v4)"
  local op="operator-$VERSION_LABEL_V4"   # the version's deploy operator (alias seeded by 04-register)
  mkdir -p "$RESIDUALS_DIR"

  start_filler "$OXIDE_V4_DIR" "$NODE_V4_URL" "$payer"
  ( cd "$sc"
    yarn build
    # Accounts must pre-exist before use (accountStore.load throws on a missing alias).
    ops deploy:create-l2-account "$op" || true
    ops deploy:create-l2-account bob || true
    ops deploy:create-l2-account carol || true

    # Main usage flow: deposit→claim, transfer, withdraw→L1 finalize.
    ops ops:mint-and-deposit "$op" 500
    ops ops:transfer "$op" bob 200
    burn="$(ops ops:withdraw-initiate "$op" "$ANVIL_ACCT0" 300 | sed -n 's/^BURN_TX_HASH=//p' | head -1)"
    log "v4 withdraw burn tx $burn"
    ops ops:withdraw-finalize "$burn" 0

    # Refund residuals (the drain-v4 inputs):
    #   frozen-notes      = the unspent operator + bob L2 notes that survive the flow (no extra op;
    #                       drained by alias from the frozen archive).
    #   frozen-deposit    = a deposit absorbed into L2 but never claimed (deposit-only, filler running).
    #   in-flight-withdraw= a burn whose L1 finalize is deliberately NOT run; record the burn tx hash.
    ops ops:deposit-only carol 150 "$RESIDUALS_DIR/frozen_deposit.json"
    inflight_burn="$(ops ops:withdraw-initiate bob "$ANVIL_ACCT0" 50 | sed -n 's/^BURN_TX_HASH=//p' | head -1)"
    jq -n --arg b "$inflight_burn" --arg r "$ANVIL_ACCT0" \
      '{category:"withdrawal-refund (in-flight withdrawal)",fromAlias:"bob",l1Recipient:$r,amount:"50",burnTxHash:$b,withdrawalIndex:0}' \
      > "$RESIDUALS_DIR/inflight_withdrawal.json"
    log "v4 in-flight residual burn tx $inflight_burn (NOT finalized)"
  )
  stop_filler

  # unprocessed-deposit: created LAST with NO filler so its inbox leaf is never absorbed into L2.
  ( cd "$sc" && ops ops:deposit-only carol 75 "$RESIDUALS_DIR/unprocessed_deposit.json" )
  log "v4 usage flow green; 4 refund residuals left under $RESIDUALS_DIR"
}

do_deploy_v5() {
  step "5  deploy v5 oxide (label $VERSION_LABEL_V5, real Nitro EC2) from $OXIDE_V5_DIR"
  # v5 builds with the current (20260528) toolchain on PATH; no cross-version nargo/bb pin needed.
  deploy_version "$OXIDE_V5_DIR" v5 "$VERSION_LABEL_V5" "$NODE_V5_URL" "$SEED_FPC_V5" "$RELAYER_KEY_V5"
  log "v5 oxide deployed: 01→07 green on its own EC2 host"
}

do_upgrade() {
  step "6  governance cutover ⇒ v5 canonical, v4 non-canonical"
  run_in "$HARNESS_DIR" make upgrade
  log "cutover done: v5 canonical, v4 rollup non-canonical (permissionlessly freezable)"
}

do_freeze_v4() {
  step "7  permissionless v4 freeze (non-owner EOA $( cast wallet address --private-key "$FREEZE_EOA_KEY" 2>/dev/null ))"
  dump_env "$OXIDE_V4_DIR" "$VERSION_LABEL_V4"
  # Freeze from a non-owner EOA: succeeds only because the v4 rollup is now non-canonical.
  ( cd "$OXIDE_V4_DIR/yarn-project/scripts" && yarn build && L1_PRIVATE_KEY="$FREEZE_EOA_KEY" ops ops:freeze )
  log "v4 portal frozen permissionlessly"
}

do_drain_v4() {
  step "8  drain the 4 v4 refund residuals; reconcile L1 ERC20"
  dump_env "$OXIDE_V4_DIR" "$VERSION_LABEL_V4"
  local sc="$OXIDE_V4_DIR/yarn-project/scripts"
  local payer; payer="$(filler_payer v4)"
  local op="operator-$VERSION_LABEL_V4"   # same deploy operator whose notes use-v4 left frozen
  local inflight_burn inflight_idx
  inflight_burn="$(jq -r '.burnTxHash' "$RESIDUALS_DIR/inflight_withdrawal.json")"
  inflight_idx="$(jq -r '.withdrawalIndex // 0' "$RESIDUALS_DIR/inflight_withdrawal.json")"
  # frozen-notes needs the witness-reference block (freeze checkpoint+1) produced first, so keep the
  # filler running to advance the node tip past the freeze checkpoint. start_filler/stop_filler run in
  # the main shell (not the subshell below) so FILLER_PID is visible to the gap-#8 `trap stop_filler
  # EXIT INT TERM`: if any refund op fails under `set -e`, the trap reaps the filler instead of leaking it.
  start_filler "$OXIDE_V4_DIR" "$NODE_V4_URL" "$payer"
  ( cd "$sc"
    yarn build
    # Send the five refund txs from a dedicated EOA (acct1), not acct0: acct0 is the harness
    # sequencer/driver publisher, and sharing its nonce space silently drops a back-to-back refund tx
    # (the wrapper still prints a hash), leaving escrow unreconciled. The portal refund paths are
    # permissionless (proof + TEE sig authorize; the recipient is in the proof), so any funded EOA works.
    export L1_PRIVATE_KEY="$DRAIN_EOA_KEY"
    ops ops:withdraw-frozen-notes "$op" "$R_FROZEN_NOTES"
    ops ops:withdraw-frozen-notes bob "$R_FROZEN_NOTES"
    # in-flight withdrawal: refund the unfinalized published burn (epoch<=frozenEpoch path).
    ops ops:withdraw-pending-message "$inflight_burn" "$inflight_idx"
    # frozen-deposit + unprocessed-deposit: real Noir refund proofs + enclave 2nd-factor sig.
    ops ops:refund-frozen-deposit carol "$R_FROZEN_DEPOSIT" "$RESIDUALS_DIR/frozen_deposit.json"
    ops ops:refund-unprocessed-deposit carol "$R_UNPROCESSED" "$RESIDUALS_DIR/unprocessed_deposit.json"
  )
  stop_filler
  log "all 4 v4 refunds drained — portal escrow should reconcile to 0"
}

do_use_v5() {
  step "9  use v5 oxide: deposit→transfer→withdraw→L1 finalize"
  dump_env "$OXIDE_V5_DIR" "$VERSION_LABEL_V5"
  local sc="$OXIDE_V5_DIR/yarn-project/scripts"
  local payer; payer="$(filler_payer v5)"
  local op="operator-$VERSION_LABEL_V5"   # the version's deploy operator (alias seeded by 04-register)
  start_filler "$OXIDE_V5_DIR" "$NODE_V5_URL" "$payer"
  ( cd "$sc"
    yarn build
    ops deploy:create-l2-account "$op" || true
    ops deploy:create-l2-account bob || true
    ops ops:mint-and-deposit "$op" 500
    ops ops:transfer "$op" bob 200
    burn="$(ops ops:withdraw-initiate "$op" "$ANVIL_ACCT0" 300 | sed -n 's/^BURN_TX_HASH=//p' | head -1)"
    log "v5 withdraw burn tx $burn"
    ops ops:withdraw-finalize "$burn" 0
  )
  stop_filler
  log "v5 oxide used deposit→transfer→withdraw→L1 finalize — e2e step 8 green"
}

do_teardown() {
  step "10  teardown — terminate BOTH EC2 hosts ($VERSION_LABEL_V4 + $VERSION_LABEL_V5)"
  require_aws
  run_in "$OXIDE_V4_DIR" deploy/deploy teardown --env "$ENV_NAME" --version "$VERSION_LABEL_V4" --yes
  run_in "$OXIDE_V5_DIR" deploy/deploy teardown --env "$ENV_NAME" --version "$VERSION_LABEL_V5" --yes
  log "both EC2 hosts terminated"
}

dispatch() {
  case "$1" in
    harness-up) do_harness_up;;
    shared-l1)  do_shared_l1;;
    deploy-v4)  do_deploy_v4;;
    use-v4)     do_use_v4;;
    deploy-v5)  do_deploy_v5;;
    upgrade)    do_upgrade;;
    freeze-v4)  do_freeze_v4;;
    drain-v4)   do_drain_v4;;
    use-v5)     do_use_v5;;
    teardown)   do_teardown;;
    *)          die "unknown step: $1";;
  esac
}

# ── Step selection + run ───────────────────────────────────────────────────────
selected=()
if [[ -n "$ONLY" ]]; then
  selected=("$ONLY")
else
  started=0
  for s in "${STEPS[@]}"; do
    [[ "$s" == "teardown" && "$WITH_TEARDOWN" -eq 0 ]] && continue
    if [[ -n "$FROM" && "$started" -eq 0 ]]; then
      if [[ "$s" == "$FROM" ]]; then
        started=1
      else
        continue
      fi
    fi
    selected+=("$s")
    [[ -n "$TO" && "$s" == "$TO" ]] && break
  done
fi

[[ ${#selected[@]} -gt 0 ]] || die "no steps selected (check --from/--to/--only names; see --steps)"

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "DRY RUN — would run steps: ${selected[*]}"
  exit 0
fi
log "running steps: ${selected[*]}"
for s in "${selected[@]}"; do
  dispatch "$s"
done
log "DONE — steps completed: ${selected[*]}"
