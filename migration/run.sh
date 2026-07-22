#!/usr/bin/env bash
# v4→v5 oxide migration on Sepolia: one reproducible end-to-end orchestrator.
#
# Runs against the REAL Aztec testnet rollups (v4 non-canonical, v5 canonical, both live) and the
# standing `dev` env, whose shared layer (AccountRegistry, ENS domain, resolver-service, account-service,
# paymaster) it assumes deployed. Every flow is stealth/SIPA: deposits resolve a name to a fresh SIPA
# and a relayer sweeps it; the v4 exit refunds recover straight into freshly resolved v5 SIPAs, so the
# drain and the v5 funding are the same act. There are no withdrawals: v4's only exit is recovery, and
# v5 usage ends at spendable balances.
#
#   1  preflight         AWS session, node URLs, shared env handles, v5 worktree, deployer funds
#   2  deploy-v4         redeploy the `v4` label from scratch (teardown --complete + seed + 01→08);
#                        its resolver cutover points the env's deposits at v4
#   3  use-v4            register per-run names; SIPA-deposit → claim → transfer; stage the pre-boundary
#                        residuals: unspent notes (op + bob), swept-never-claimed deposits (carol, dave)
#   4  freeze-v4         wait for the proven tip to cover step 3 (the freeze anchors at the last proven
#                        checkpoint), then stage the erased-history residuals in the fresh unproven
#                        window — dave's claim, erin's deposit's absorption — and freeze permissionlessly
#                        (ownerless portal + non-canonical rollup)
#   5  deploy-v5         redeploy the `v5` label; its resolver cutover moves the env's deposits to v5 —
#                        the migration pivot
#   6  upgrade-accounts  ops:upgrade-account per alias: deploy each account on v5 + repoint its
#                        AccountRegistry record (updateUserL2Address)
#   7  drain-v4          recover every residual category — frozen notes (op, bob), swept-unclaimed
#                        (carol), claim-erased (dave), unprocessed (erin) — each paying to a freshly
#                        resolved — now v5 — SIPA. The v4 tree only proves and encodes each refund;
#                        the payload is broadcast as an L1 operation on v5 and the v5 relayer executes
#                        it blindly. Wait for the v5 sweeps; reconcile the escrow to 0
#   8  use-v5            recovered balances are spendable on v5: lazy-claim, transfer, summary
#   9  teardown          (opt-in --teardown) terminate both labels' EC2 hosts
#
# Usage:
#   migration/run.sh                    # steps 1..8 (teardown is opt-in)
#   migration/run.sh --from drain-v4    # resume at a step (earlier steps must already be green)
#   migration/run.sh --only freeze-v4   # run a single step
#   migration/run.sh --to use-v4        # run up to and including a step
#   migration/run.sh --teardown         # include the teardown step at the end
#   migration/run.sh --dry-run          # print the selected step plan without running anything
#   migration/run.sh --steps            # list the step names and exit
#
# Each step is fail-fast (a non-zero exit aborts the run) and independently resumable: it regenerates
# its tree's .env from SSM and rebuilds the scripts workspace before acting. Run state (run id, per-run
# aliases, observed amounts) lives in migration/state/run.json; deploy-v4 starts a fresh run.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

# Transient DNS/endpoint blips on a single AWS call must not abort a multi-hour run.
export AWS_RETRY_MODE="${AWS_RETRY_MODE:-adaptive}"
export AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-10}"

STEPS=(preflight deploy-v4 use-v4 freeze-v4 deploy-v5 upgrade-accounts drain-v4 use-v5 teardown)

FROM=""; TO=""; ONLY=""; WITH_TEARDOWN=0; DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)     FROM="$2"; shift 2;;
    --to)       TO="$2"; shift 2;;
    --only)     ONLY="$2"; shift 2;;
    --teardown) WITH_TEARDOWN=1; shift;;
    --dry-run)  DRY_RUN=1; shift;;
    --steps)    printf '%s\n' "${STEPS[@]}"; exit 0;;
    -h|--help)  sed -n '2,41p' "$0"; exit 0;;
    *)          die "unknown arg: $1";;
  esac
done

# ── Step implementations ──────────────────────────────────────────────────────

do_preflight() {
  step "1  preflight"
  for bin in jq curl node yarn python3 cast; do
    command -v "$bin" >/dev/null || die "missing binary: $bin"
  done
  require_aws
  [[ -d "$OXIDE_V4_DIR/yarn-project/node_modules" ]] \
    || die "v4 tree missing or uninstalled at $OXIDE_V4_DIR (see SETUP.md; override with OXIDE_V4_DIR)"
  [[ -d "$OXIDE_V5_DIR/yarn-project/node_modules" ]] \
    || die "v5 tree missing or uninstalled at $OXIDE_V5_DIR (see SETUP.md; override with OXIDE_V5_DIR)"
  local url cid
  for url in "$NODE_URL_V4" "$NODE_URL_V5"; do
    cid="$(l1_chain_id_of "$url")"
    [[ "$cid" == "11155111" ]] || die "node $url unreachable or not Sepolia (l1ChainId='$cid')"
    log "node $url ok (rollupVersion $(rollup_version_of "$url"))"
  done
  local k v
  for k in registry account-factory account-service-url resolver-service-url ens-domain; do
    v="$(shared_param "$k")"
    [[ -n "$v" && "$v" != "None" ]] || die "missing /oxide/$ENV_NAME/shared/$k — run the env-level deploy first"
  done
  log "shared env layer ok (domain $(ens_domain))"
  # Both labels' 01-l1 read these standing handles; the same ERC20 backing both portals is what lets
  # the v4 drain fund v5.
  local token
  token="$(l1_param token-address)"
  [[ -n "$token" && "$token" != "None" ]] || token="$(l1_param test-token-address)"
  [[ -n "$token" && "$token" != "None" ]] || die "missing /oxide/$ENV_NAME/l1/token-address — run infra/scripts/shared-l1.sh first"
  for k in price-feed cert-manager nitro-validator; do
    v="$(l1_param "$k")"
    [[ -n "$v" && "$v" != "None" ]] || die "missing /oxide/$ENV_NAME/l1/$k — run infra/scripts/shared-l1.sh first"
  done
  log "shared L1 handles ok (token $token)"
  # The .env L1 key signs the deploys, deposits, freeze, and refunds; make sure it can pay for them.
  build_scripts "$OXIDE_V4_DIR"
  if dump_env "$OXIDE_V4_DIR" v4; then
    local rpc key addr bal
    rpc="$(env_val "$OXIDE_V4_DIR" ETHEREUM_HOST)"; key="$(env_val "$OXIDE_V4_DIR" L1_PRIVATE_KEY)"
    addr="$(cast wallet address --private-key "$key")"
    bal="$(cast balance "$addr" --rpc-url "$rpc")"
    int_ge "$bal" 50000000000000000 || die "deployer $addr has $bal wei — needs >= 0.05 Sepolia ETH"
    log "deployer $addr balance $bal wei"
    local label raddr rbal
    for label in v4 v5; do
      raddr="$(ssm_get "/oxide/$ENV_NAME/versions/$label/relayer-address")"
      if [[ -n "$raddr" && "$raddr" != "None" ]]; then
        rbal="$(cast balance "$raddr" --rpc-url "$rpc")"
        int_ge "$rbal" 10000000000000000 || log "WARNING: $label relayer $raddr has $rbal wei (< 0.01 ETH)"
      else
        log "WARNING: no relayer-address seeded for $label — seed a funded relayer key before deploy"
      fi
    done
  else
    log "WARNING: could not dump v4 .env (label never seeded?) — skipping balance checks"
  fi
}

do_deploy_v4() {
  step "2  deploy v4 (label v4, real Nitro EC2, resolver cutover → v4)"
  rm -f "$RUN_STATE" # a fresh v4 deployment starts a fresh run
  deploy_version "$OXIDE_V4_DIR" v4 "$NODE_URL_V4" "$SEED_FPC_V4" \
    NARGO="$NARGO_V4" \
    PATH="$AZTEC_V4_BIN:$PATH"
  log "v4 deployed: 01→08 green, portal renounced, env deposits resolve to v4"
}

do_use_v4() {
  step "3  use v4: register names, SIPA deposits → claim → transfer; stage the pre-boundary residuals"
  ensure_aliases
  local domain; domain="$(ens_domain)"
  dump_env "$OXIDE_V4_DIR" v4
  build_scripts "$OXIDE_V4_DIR"

  local a
  for a in $(ALIASES); do
    opsjs "$OXIDE_V4_DIR" deploy/create_l2_account.js "$a"
    opsjs "$OXIDE_V4_DIR" ops/register_name.js --env "$ENV_NAME" --alias "$a"
  done

  # Deposit to op and spend from it (the transfer lazy-claims the swept deposit).
  local swept
  swept="$(sipa_deposit "$OXIDE_V4_DIR" "$ALIAS_OP.$domain" "$DEPOSIT_OP")"
  jset '.v4.opSwept' "$swept"
  wait_l2_balance "$OXIDE_V4_DIR" "$ALIAS_OP" "$swept" >/dev/null
  opsjs "$OXIDE_V4_DIR" ops/transfer.js "$ALIAS_OP" "$ALIAS_BOB" "$TRANSFER_OP_BOB"
  jset '.v4.opNotes' "$(int_sub "$swept" "$TRANSFER_OP_BOB")"
  jset '.v4.bobNotes' "$TRANSFER_OP_BOB"

  # carol's residual: swept into the portal but never claimed on L2 (nothing ever spends as carol).
  jset '.v4.carolSwept' "$(sipa_deposit "$OXIDE_V4_DIR" "$ALIAS_CAROL.$domain" "$DEPOSIT_CAROL")"
  # dave's deposit must sit inside frozen history; his claim, staged in freeze-v4, gets erased by the freeze.
  jset '.v4.daveSwept' "$(sipa_deposit "$OXIDE_V4_DIR" "$ALIAS_DAVE.$domain" "$DEPOSIT_DAVE")"
  log "v4 usage green. op notes $(jget '.v4.opNotes'), bob notes $(jget '.v4.bobNotes'), carol unclaimed $(jget '.v4.carolSwept'), dave unclaimed $(jget '.v4.daveSwept')"
}

do_freeze_v4() {
  step "4  freeze v4: prove out the pre-boundary state, stage the erased-history residuals, freeze"
  ensure_aliases
  local domain; domain="$(ens_domain)"
  dump_env "$OXIDE_V4_DIR" v4
  build_scripts "$OXIDE_V4_DIR"
  # The freeze anchors at the last proven checkpoint; step 3's notes and deposits must be inside it or
  # the drain has nothing to prove against.
  wait_proven_covers_tip "$NODE_URL_V4"
  # The wait just crossed a proof boundary, opening a fresh unproven window (~one epoch). Everything
  # below lands inside it and is erased by the freeze: dave's claim (in frozen history his deposit is
  # still unclaimed) and erin's deposit's L2 absorption (in frozen history her inbox leaf is unprocessed).
  local boundary after
  boundary="$(proven_block_of "$NODE_URL_V4")"
  opsjs "$OXIDE_V4_DIR" ops/transfer.js "$ALIAS_DAVE" "$ALIAS_DAVE" "$TRANSFER_DAVE_SELF"
  jset '.v4.erinSwept' "$(sipa_deposit "$OXIDE_V4_DIR" "$ALIAS_ERIN.$domain" "$DEPOSIT_ERIN")"
  after="$(proven_block_of "$NODE_URL_V4")"
  if [[ "$after" == "$boundary" ]]; then
    jset '.freeze.race' won
  else
    # An epoch proof landed mid-staging, so dave's claim and/or erin's absorption may be proven after
    # all; the drain falls back to frozen-notes for dave and the swept-deposit refund for erin.
    jset '.freeze.race' lost
    log "WARNING: proven tip moved $boundary → $after during residual staging; drain uses fallback paths"
  fi
  opsjs "$OXIDE_V4_DIR" ops/freeze.js
  log "v4 portal frozen (erased-history race: $(jget '.freeze.race'))"
}

do_deploy_v5() {
  step "5  deploy v5 (label v5, real Nitro EC2, resolver cutover → v5 = the migration pivot)"
  # v5 builds with the ambient (current) toolchain; no cross-version pin needed.
  deploy_version "$OXIDE_V5_DIR" v5 "$NODE_URL_V5" "$SEED_FPC_V5"
  log "v5 deployed: 01→08 green, env deposits now resolve to v5"
}

do_upgrade_accounts() {
  step "6  upgrade accounts to v5 (deploy on v5 + AccountRegistry updateUserL2Address)"
  ensure_aliases
  [[ -n "$(jget '.v4.opSwept')" ]] || die "no use-v4 state recorded — run use-v4 first"
  # The upgrade runs from the v5 tree (it deploys the account under the v5 class and rewrites the
  # account file with the new address); the v4 tree keeps the original v4-address files for the drain.
  local a src dst
  for a in $(ALIASES); do
    src="$OXIDE_V4_DIR/yarn-project/scripts/.accounts/$a.json"
    dst="$OXIDE_V5_DIR/yarn-project/scripts/.accounts/$a.json"
    [[ -f "$src" ]] || die "missing $src — did use-v4 run in this tree?"
    mkdir -p "$(dirname "$dst")"
    cp "$src" "$dst"
  done
  dump_env "$OXIDE_V5_DIR" v5
  build_scripts "$OXIDE_V5_DIR"
  for a in $(ALIASES); do
    opsjs "$OXIDE_V5_DIR" ops/upgrade_account.js --env "$ENV_NAME" --alias "$a"
  done
  log "all five accounts live on v5; their names now resolve to v5 SIPAs"
}

# Prove + encode one recovery in the v4 tree, then broadcast it on v5 from the alias's own v5 account.
# The refund itself lands asynchronously when the v5 relayer executes the operation; the sweep wait in
# do_drain_v4 is what observes it.
drain_exit() { # drain_exit <alias> <v4-refund-script> [args...]
  local a="$1"; shift
  local payload="$STATE_DIR/l1op_${a}.json"
  opsjs "$OXIDE_V4_DIR" "$@" --emit-l1-op "$payload"
  opsjs "$OXIDE_V5_DIR" ops/broadcast_l1_operation.js "$payload" "$a"
}

do_drain_v4() {
  step "7  drain v4 into v5: broadcast all four residual recoveries as L1 operations for the v5 relayer"
  ensure_aliases
  local domain; domain="$(ens_domain)"
  dump_env "$OXIDE_V4_DIR" v4
  dump_env "$OXIDE_V5_DIR" v5
  build_scripts "$OXIDE_V4_DIR"
  build_scripts "$OXIDE_V5_DIR"

  # Each recovery pays to a fresh SIPA of the same name — post-cutover these are v5 deposits, so the
  # exit from v4 IS the funding of v5. Resolution also makes the resolver broadcast the SIPA note on
  # v5, which is how the recipient and the v5 relayer discover it. The v4 tree never submits to L1:
  # it emits (target, payoutToken, calldata) payloads the v5 tree broadcasts, and the v5 relayer
  # executes them through the OperationExecutor without knowing they are v4 exits (the funded v4 exit
  # subsidy manager, named inside the payload, is what pays it). The refunded marker means "broadcast
  # done": rebroadcasting a saved payload by hand is safe (operations are content-keyed), a re-proof
  # of an executed refund reverts.
  local a sipa
  for a in "$ALIAS_OP" "$ALIAS_BOB"; do
    ensure_drain_sipa "$a" "$a.$domain"
    if refund_done "$a"; then log "$a: exit already broadcast; skipping"; else
      drain_exit "$a" ops/refund_frozen_notes.js "$a" "$RESOLVED_SIPA"
      mark_refunded "$a"
    fi
  done
  ensure_drain_sipa "$ALIAS_CAROL" "$ALIAS_CAROL.$domain"
  if refund_done "$ALIAS_CAROL"; then log "$ALIAS_CAROL: exit already broadcast; skipping"; else
    drain_exit "$ALIAS_CAROL" ops/refund_swept_deposit.js "$ALIAS_CAROL" "$RESOLVED_SIPA"
    mark_refunded "$ALIAS_CAROL"
  fi

  # dave: his claim lives in erased history, so in frozen history the deposit is unclaimed. The pending
  # chain disagrees, so the claimed-filter is bypassed. A lost staging race means the claim got proven
  # after all and dave holds ordinary frozen notes instead.
  local race; race="$(jget '.freeze.race')"
  ensure_drain_sipa "$ALIAS_DAVE" "$ALIAS_DAVE.$domain"
  if refund_done "$ALIAS_DAVE"; then log "$ALIAS_DAVE: exit already broadcast; skipping"; else
    if [[ "$race" == "lost" ]]; then
      drain_exit "$ALIAS_DAVE" ops/refund_frozen_notes.js "$ALIAS_DAVE" "$RESOLVED_SIPA"
    else
      drain_exit "$ALIAS_DAVE" ops/refund_swept_deposit.js "$ALIAS_DAVE" "$RESOLVED_SIPA" --assume-unclaimed
    fi
    mark_refunded "$ALIAS_DAVE"
  fi

  # erin: her deposit's absorption lives in erased history, so in frozen history the inbox leaf was
  # never absorbed. A lost race means the absorption got proven and she is an ordinary unclaimed deposit.
  ensure_drain_sipa "$ALIAS_ERIN" "$ALIAS_ERIN.$domain"
  if refund_done "$ALIAS_ERIN"; then log "$ALIAS_ERIN: exit already broadcast; skipping"; else
    if [[ "$race" == "lost" ]]; then
      drain_exit "$ALIAS_ERIN" ops/refund_swept_deposit.js "$ALIAS_ERIN" "$RESOLVED_SIPA"
    else
      drain_exit "$ALIAS_ERIN" ops/refund_unprocessed_swept_deposit.js "$ALIAS_ERIN" "$RESOLVED_SIPA"
    fi
    mark_refunded "$ALIAS_ERIN"
  fi

  # The v5 relayer executes each exit (wait_sweep's 30 min budget covers its poll cadence), then
  # sweeps the recovery SIPA; record what actually arrived.
  local out swept
  for a in $(ALIASES); do
    sipa="$(jget ".drain[\"$a\"].sipa")"
    out="$(opsjs "$OXIDE_V4_DIR" ops/wait_sweep.js "$sipa" "$(jget ".drain[\"$a\"].fromBlock")" | tee /dev/stderr)"
    swept="$(echo "$out" | sed -n 's/^SWEEP_AMOUNT=//p' | tail -1)"
    [[ -n "$swept" ]] || die "no sweep amount for $a ($sipa)"
    jset ".drain[\"$a\"].swept" "$swept"
  done

  # Reconcile: every escrowed token left v4 (poll — the balance read can trail the refund writes).
  local token portal rpc escrow deadline
  token="$(env_val "$OXIDE_V4_DIR" TOKEN_ADDRESS)"; portal="$(env_val "$OXIDE_V4_DIR" PORTAL_ADDRESS)"
  rpc="$(env_val "$OXIDE_V4_DIR" ETHEREUM_HOST)"
  deadline=$((SECONDS + 300))
  while :; do
    escrow="$(cast call "$token" 'balanceOf(address)(uint256)' "$portal" --rpc-url "$rpc" | awk '{print $1}')"
    [[ "$escrow" == "0" ]] && break
    (( SECONDS < deadline )) || die "v4 portal $portal still escrows $escrow tokens after the drain"
    sleep 15
  done
  log "v4 drained: portal escrow 0; recoveries swept on v5: op $(jget ".drain[\"$ALIAS_OP\"].swept"), bob $(jget ".drain[\"$ALIAS_BOB\"].swept"), carol $(jget ".drain[\"$ALIAS_CAROL\"].swept"), dave $(jget ".drain[\"$ALIAS_DAVE\"].swept"), erin $(jget ".drain[\"$ALIAS_ERIN\"].swept")"
}

do_use_v5() {
  step "8  use v5: recovered balances are spendable"
  ensure_aliases
  dump_env "$OXIDE_V5_DIR" v5
  build_scripts "$OXIDE_V5_DIR"
  local a min
  for a in $(ALIASES); do
    min="$(jget ".drain[\"$a\"].swept")"
    [[ -n "$min" ]] || die "no drain state for $a — run drain-v4 first"
    wait_l2_balance "$OXIDE_V5_DIR" "$a" "$min" >/dev/null
  done
  opsjs "$OXIDE_V5_DIR" ops/transfer.js "$ALIAS_OP" "$ALIAS_BOB" "$TRANSFER_V5"
  log "final v5 balances:"
  for a in $(ALIASES); do
    opsjs "$OXIDE_V5_DIR" ops/balance_of.js "$a" | tail -1 >&2
  done
  log "MIGRATION COMPLETE: all v4 value exited through recovery into v5 and is spendable there."
}

do_teardown() {
  step "9  teardown — terminate both labels' EC2 hosts"
  require_aws
  run_in "$OXIDE_V4_DIR" deploy/deploy teardown --env "$ENV_NAME" --version v4 --yes
  run_in "$OXIDE_V5_DIR" deploy/deploy teardown --env "$ENV_NAME" --version v5 --yes
  log "both labels' hosts terminated"
}

dispatch() {
  case "$1" in
    preflight)        do_preflight;;
    deploy-v4)        do_deploy_v4;;
    use-v4)           do_use_v4;;
    freeze-v4)        do_freeze_v4;;
    deploy-v5)        do_deploy_v5;;
    upgrade-accounts) do_upgrade_accounts;;
    drain-v4)         do_drain_v4;;
    use-v5)           do_use_v5;;
    teardown)         do_teardown;;
    *)                die "unknown step: $1";;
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
