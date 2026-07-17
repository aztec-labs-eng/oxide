#!/usr/bin/env bash
# Shared configuration and helpers for the v4→v5 migration orchestrator (run.sh).
#
# The orchestrator drives two oxide trees against the real Aztec Sepolia testnet rollups (v4
# non-canonical, v5 canonical, both producing blocks) and the standing `dev` AWS env:
#   - this checkout (the driver): only the orchestrator itself runs here; it needs no yarn install
#   - the v4 tree (a worktree of the v4 branch, Aztec 4.3.0 deps): deploys, uses, freezes, drains v4
#   - the v5 tree (a worktree of main, Aztec 5.0.1 deps): deploys + uses v5 oxide
# v4 and v5 Aztec deps cannot coexist in one node_modules, so each tree has its own install; the
# orchestrator changes directory between them per step. See SETUP.md for creating the worktrees.
#
# A run takes ownership of the dev env: it redeploys the `v4` and `v5` version labels from scratch and
# moves the env's single resolver record between them (the deploy's 07-resolver-cutover), so nothing
# else can rely on dev name resolution while a run is active, and two runs cannot execute concurrently.
set -euo pipefail

MIGRATION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DRIVER_DIR="$(cd "$MIGRATION_DIR/.." && pwd)"
OXIDE_V4_DIR="${OXIDE_V4_DIR:-${DRIVER_DIR}-v4}"
OXIDE_V5_DIR="${OXIDE_V5_DIR:-${DRIVER_DIR}-v5}"
STATE_DIR="$MIGRATION_DIR/state"
RUN_STATE="$STATE_DIR/run.json"
mkdir -p "$STATE_DIR"

ENV_NAME="${ENV_NAME:-dev}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"
export AWS_REGION="$AWS_DEFAULT_REGION"
export AWS_PAGER=""

# Hosted Aztec testnet nodes, one per rollup.
NODE_URL_V4="${NODE_URL_V4:-https://v4.testnet.rpc.aztec-labs.com}"
NODE_URL_V5="${NODE_URL_V5:-https://v5.testnet.rpc.aztec-labs.com}"

# Each tree's pinned SponsoredFPC, already published + funded on its rollup (the pin's artifact + salt
# are baked into the tree's deploy code; the address is only a seed input).
SEED_FPC_V4="${SEED_FPC_V4:-0x254082b62f9108d044b8998f212bb145619d91bfcd049461d74babb840181257}"
SEED_FPC_V5="${SEED_FPC_V5:-0x2434439198e49171a35c18f6a7bd32cc193eabf708c629051d8a563f6d40e096}"

# Sweeps and finalizations must land regardless of relayer pricing; the deploy funds both subsidy
# managers (08-fund-subsidies), and this flag removes profitability from the equation entirely.
# Inherited by both 06-relayer stagings (relayer-stage.sh forwards it when set).
export OXIDE_RELAYER_ALLOW_UNPROFITABLE="${OXIDE_RELAYER_ALLOW_UNPROFITABLE:-true}"

# Slow polls not to overwhelm the RPC. The L1-operation poll can afford this too: a broadcast payload
# stays recoverable until its L2 tx finalizes (epoch scale, ~30-60 min), far above a 120s cycle.
export OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS="${OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS:-120000}"
export OXIDE_RELAYER_L1_OPERATIONS_POLL_INTERVAL_MS="${OXIDE_RELAYER_L1_OPERATIONS_POLL_INTERVAL_MS:-120000}"
export OXIDE_RESOLVER_POLL_INTERVAL_MS="${OXIDE_RESOLVER_POLL_INTERVAL_MS:-120000}"

# Usage-flow amounts (18-dec token units). Kept under 2^63 so bash arithmetic stays exact.
DEPOSIT_OP="${DEPOSIT_OP:-5000000000000000000}"        # 5 TST SIPA-deposited to op
TRANSFER_OP_BOB="${TRANSFER_OP_BOB:-2000000000000000000}" # 2 TST transferred op → bob on v4 L2
DEPOSIT_CAROL="${DEPOSIT_CAROL:-1500000000000000000}"  # 1.5 TST swept for carol, never claimed
DEPOSIT_DAVE="${DEPOSIT_DAVE:-2000000000000000000}"    # 2 TST swept for dave pre-boundary; his claim is erased
TRANSFER_DAVE_SELF="${TRANSFER_DAVE_SELF:-500000000000000000}" # 0.5 TST dave self-transfer = the erased claim
DEPOSIT_ERIN="${DEPOSIT_ERIN:-1000000000000000000}"    # 1 TST swept for erin post-boundary; absorption is erased
TRANSFER_V5="${TRANSFER_V5:-1000000000000000000}"      # 1 TST transferred op → bob on v5 L2

# Aztec-bundled forge/cast for L1 reads + the deploys.
export PATH="$HOME/.aztec/current/internal-bin:$PATH"

AZTEC_V4_BIN="${AZTEC_V4_BIN:-$HOME/.aztec/versions/4.3.0/internal-bin}"
NARGO_V4="${NARGO_V4:-$AZTEC_V4_BIN/nargo}"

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
    die "AWS creds unavailable — export AWS_PROFILE and run 'aws sso login' (HALT: interactive)."
  fi
  log "AWS ok: $(aws sts get-caller-identity --query Account --output text)"
}

ssm_get() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text 2>/dev/null || true; }
shared_param() { ssm_get "/oxide/$ENV_NAME/shared/$1"; }
l1_param() { ssm_get "/oxide/$ENV_NAME/l1/$1"; }

# Big-int compare (amounts exceed what some shells handle; python is already a deploy prerequisite).
int_ge() { python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= int(sys.argv[2]) else 1)' "$1" "$2"; }
int_sub() { python3 -c 'import sys; print(int(sys.argv[1]) - int(sys.argv[2]))' "$1" "$2"; }

# The live rollup version served by a node (a hash of the rollup deployment params, not a counter).
rollup_version_of() {
  curl -s -m15 -X POST "$1" -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"node_getNodeInfo","params":[]}' | jq -r '.result.rollupVersion // empty'
}
l1_chain_id_of() {
  curl -s -m15 -X POST "$1" -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"node_getNodeInfo","params":[]}' | jq -r '.result.l1ChainId // empty'
}
pending_block_of() {
  curl -s -m15 -X POST "$1" -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"node_getBlockNumber","params":[]}' | jq -r '.result // empty'
}
proven_block_of() {
  curl -s -m15 -X POST "$1" -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"node_getProvenBlockNumber","params":[]}' | jq -r '.result // empty'
}

# The portal freeze snapshots the rollup's last PROVEN checkpoint; any tx in the unproven window at
# freeze time is erased from frozen history, making its notes unrecoverable via the frozen-notes path.
# Gate the freeze on the proven tip covering everything produced so far. Proofs land in epoch batches
# (~30-60 min on the testnet), so this wait is real but bounded.
wait_proven_covers_tip() { # wait_proven_covers_tip <node_url> [timeout_s]
  local url="$1" timeout="${2:-5400}" tip proven
  local deadline=$((SECONDS + timeout))
  tip="$(pending_block_of "$url")"
  [[ "$tip" =~ ^[0-9]+$ ]] || die "cannot read pending tip from $url"
  log "waiting for proven tip >= $tip on $url (epoch proof cadence: expect up to ~1h)..."
  while (( SECONDS < deadline )); do
    proven="$(proven_block_of "$url")"
    if [[ "$proven" =~ ^[0-9]+$ ]] && (( proven >= tip )); then
      log "proven tip $proven covers $tip"
      return 0
    fi
    sleep 60
  done
  die "proven tip never reached $tip within ${timeout}s (last: '${proven:-unreadable}')"
}

# ── Run state (migration/state/run.json): run id, per-run aliases, observed amounts ──
jset() { # jset <jq-path-expr> <value>
  local expr="$1" val="$2" tmp; tmp="$(mktemp)"
  [[ -f "$RUN_STATE" ]] || echo '{}' > "$RUN_STATE"
  jq --arg v "$val" "$expr=\$v" "$RUN_STATE" > "$tmp" && mv "$tmp" "$RUN_STATE"
}
jget() { [[ -f "$RUN_STATE" ]] && jq -r "$1 // empty" "$RUN_STATE" 2>/dev/null || true; }

# Aliases are unique per run: the shared Registry outlives runs, and a reused name would still carry the
# previous run's record (possibly already upgraded to a prior v5), breaking version-binding assumptions.
ensure_aliases() {
  RUN_ID="$(jget '.runId')"
  if [[ -z "$RUN_ID" ]]; then
    RUN_ID="$(date +%m%d%H%M)"
    jset '.runId' "$RUN_ID"
    log "new run id $RUN_ID"
  fi
  ALIAS_OP="op-$RUN_ID"; ALIAS_BOB="bob-$RUN_ID"; ALIAS_CAROL="carol-$RUN_ID"
  ALIAS_DAVE="dave-$RUN_ID"; ALIAS_ERIN="erin-$RUN_ID"
}
ALIASES() { echo "$ALIAS_OP $ALIAS_BOB $ALIAS_CAROL $ALIAS_DAVE $ALIAS_ERIN"; }

ens_domain() {
  local d; d="$(shared_param ens-domain)"
  [[ -n "$d" && "$d" != "None" ]] || die "no /oxide/$ENV_NAME/shared/ens-domain — env-level deploy missing"
  printf '%s' "$d"
}

# ── Regenerate yarn-project/scripts/.env for a given tree+label from SSM ───────
dump_env() {
  local repo="$1" version="$2"
  log "dumping .env for $repo (version $version) from /oxide/$ENV_NAME SSM handles"
  node "$MIGRATION_DIR/dump_env.mjs" "$ENV_NAME" "$version" "$repo"
}

# Read a value from a tree's generated .env.
env_val() { grep "^$2=" "$1/yarn-project/scripts/.env" | head -1 | cut -d= -f2-; }

# ── ops runners ────────────────────────────────────────────────────────────────
# The package's ops:* scripts each run a full `yarn build` per call; the orchestrator builds once per
# step (build_scripts) and runs the built entrypoints directly.
build_scripts() { run_in "$1/yarn-project/scripts" yarn build; }
opsjs() { # opsjs <tree> <dest-relative-script> [args...]
  local dir="$1" script="$2"; shift 2
  log "($dir) node dest/$script $*"
  ( cd "$dir/yarn-project/scripts" && node "dest/$script" "$@" )
}

# Poll balance-of (notes + swept-but-unclaimed deposits) until it reaches <min>; L1→L2 messages ripen a
# couple of L2 blocks after the sweep, so a deposit is not spendable the moment the Sweep event lands.
wait_l2_balance() { # wait_l2_balance <tree> <alias> <min> [timeout_s]
  local dir="$1" alias="$2" min="$3" timeout="${4:-2400}"
  local deadline=$((SECONDS + timeout)) bal=""
  log "waiting for $alias L2 balance >= $min ..."
  while (( SECONDS < deadline )); do
    bal="$( (cd "$dir/yarn-project/scripts" && node dest/ops/balance_of.js "$alias" 2>/dev/null) | sed -n "s/^$alias (0x[0-9a-fA-F]*): //p" | tail -1 )"
    if [[ "$bal" =~ ^[0-9]+$ ]] && int_ge "$bal" "$min"; then
      log "$alias balance $bal"
      printf '%s' "$bal"
      return 0
    fi
    sleep 30
  done
  die "$alias L2 balance never reached $min (last: '${bal:-unreadable}')"
}

# SIPA-deposit <amount> to <name> from <tree>: mint + deposit + wait for the relayer sweep; prints the
# swept amount (the deposit minus the sweep fee — the number every later reconciliation uses).
sipa_deposit() { # sipa_deposit <tree> <name> <amount>
  local out swept
  out="$(opsjs "$1" ops/mint_and_deposit.js "$2" "$3" | tee /dev/stderr)"
  swept="$(echo "$out" | grep 'deposit settled' | grep -oE 'amount=[0-9]+' | head -1 | cut -d= -f2)"
  [[ -n "$swept" ]] || die "could not parse swept amount for $2"
  printf '%s' "$swept"
}

# Resolve <name> to a fresh SIPA; sets RESOLVED_SIPA + RESOLVED_FROM_BLOCK.
resolve_sipa() { # resolve_sipa <tree> <name>
  local dir="$1" name="$2" out
  out="$(opsjs "$dir" ops/resolve_name.js "$name")"
  echo "$out" >&2
  RESOLVED_SIPA="$(echo "$out" | sed -n 's/^SIPA=//p' | tail -1)"
  RESOLVED_FROM_BLOCK="$(echo "$out" | sed -n 's/^L1_BLOCK=//p' | tail -1)"
  [[ "$RESOLVED_SIPA" == 0x* && "$RESOLVED_FROM_BLOCK" =~ ^[0-9]+$ ]] || die "could not resolve $name to a SIPA"
}

# The drain must be re-runnable: a re-resolved SIPA would orphan a recovery already refunded to the
# recorded one, and a re-submitted refund reverts on L1. Reuse the recorded SIPA when present, and skip
# refunds marked done (mark_refunded after each success).
ensure_drain_sipa() { # ensure_drain_sipa <alias> <name>; sets RESOLVED_SIPA + RESOLVED_FROM_BLOCK
  local a="$1" name="$2"
  RESOLVED_SIPA="$(jget ".drain[\"$a\"].sipa")"
  RESOLVED_FROM_BLOCK="$(jget ".drain[\"$a\"].fromBlock")"
  if [[ -z "$RESOLVED_SIPA" ]]; then
    resolve_sipa "$OXIDE_V4_DIR" "$name"
    jset ".drain[\"$a\"].sipa" "$RESOLVED_SIPA"
    jset ".drain[\"$a\"].fromBlock" "$RESOLVED_FROM_BLOCK"
  else
    log "$a: reusing recorded recovery SIPA $RESOLVED_SIPA"
  fi
}
refund_done() { [[ -n "$(jget ".drain[\"$1\"].refunded")" ]]; }
mark_refunded() { jset ".drain[\"$1\"].refunded" 1; }

# ── Version deploy: rebuild a label from scratch against its live rollup ───────
# teardown --complete terminates the label's stale hosts and clears every deploy output (the prior
# portal is frozen or superseded); the seed inputs — node URL, pinned FPC, relayer key — survive, and
# the seed re-asserts them (--force) with the rollup version pinned from the live node. The L1 shared
# handles (token, price feed, cert manager, nitro validator) come from the env's standing shared-l1
# deploy; preflight verifies them. The deploy stops at 08-fund-subsidies: 09-smoke's direct operator
# deposit would sit in the portal escrow forever and break the drain's escrow-0 reconciliation (the
# use-v4/use-v5 steps are the smoke). Trailing KEY=VAL args become an env prefix on the seed + deploy
# (v4 pins its nargo/bb toolchain).
deploy_version() { # deploy_version <dir> <label> <node_url> <seed_fpc> [KEY=VAL ...]
  local dir="$1" label="$2" node_url="$3" fpc="$4"; shift 4
  require_aws
  run_in "$dir" deploy/deploy teardown --env "$ENV_NAME" --version "$label" --complete --yes
  local rollup_ver; rollup_ver="$(rollup_version_of "$node_url")"
  [[ -n "$rollup_ver" ]] || die "node $node_url unreachable (rollup version unknown)"
  run_in "$dir" env "$@" deploy/deploy seed --env "$ENV_NAME" --version "$label" \
    --aztec-node-url "$node_url" --sponsored-fpc "$fpc" \
    --rollup-version "$rollup_ver" --force
  run_in "$dir" env "$@" deploy/deploy --env "$ENV_NAME" --version "$label" --to 08-fund-subsidies --yes
}
