#!/usr/bin/env bash
#
# Stand up a whole oxide deployment env in an empty AWS account, from the account bootstrap through
# to a running version — the sequence that is otherwise five scripts, two hand-applied Terraform
# roots and a funding wait, run in an order that is only written down in a doc.
#
# Named `bringup`, not `deploy`, because it is neither of the two deploys it ends with: `deploy/deploy`
# owns one version, `deploy/deploy-deployment-env` owns the environment, and this runs the whole
# account once.
#
# This is a hand-run script and it stays that way. It applies the two roots that mutate IAM and mint
# KMS keys, so it needs SSO admin credentials and must never be wired into a workflow.
#
# Every step that costs money, mints a key, or broadcasts a transaction is gated: the script prints
# what is about to happen and requires the deployment env name to be typed back. `--yes` drops the
# gates for the idempotent re-run case; it deliberately does NOT drop the two gates that are not
# recoverable (key creation and the L1 broadcast), because a KMS key can only be scheduled for
# deletion and a broadcast cannot be taken back.
#
# Resumable: every step is idempotent and `--from` / `--to` / `--only` restrict the range, because
# the funding step is a wait on a human and the whole thing should be restartable around it.
#
# Usage:
#   AWS_PROFILE=oxide-sandbox infra/scripts/bringup.sh --deployment-env sandbox --version v1
#   ... --from keys            resume at the keys apply
#   ... --only shared-l1       run one step
#   ... --plan                 preflight + print the sequence, touch nothing
#
# Steps:
#   preflight    tools, credentials, account guard, placeholders; creates the state backend
#   bootstrap    infra/bootstrap — IAM, KMS, ECR, buckets, SSM handles   (hand-applied, gated)
#   keys         infra/keys      — the KMS signing keys                  (hand-applied, gated)
#   fund         wait until the published deployer address holds L1 gas  (human)
#   secrets      seed-secrets.sh + seed_deployment_env_keys              (human, prompts)
#   shared-l1    the version-independent L1 contracts                    (broadcasts, gated)
#   env          deploy/deploy-deployment-env                            (broadcasts, gated)
#   seed-version the per-version SSM inputs                              (human, prompts)
#   version      deploy/deploy                                           (broadcasts, gated)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$INFRA_DIR/.." && pwd)"
ENVS_JSON="$INFRA_DIR/envs.json"

STEPS=(preflight bootstrap keys fund secrets shared-l1 env seed-version version)
# Not skippable by --yes: minting a key that can only be scheduled for deletion, and the three steps
# that put transactions on chain.
UNSKIPPABLE=(keys shared-l1 env version)

DEPLOYMENT_ENV_NAME=""
VERSION=""
AUTO_YES=false
PLAN=false
FROM=""; TO=""; ONLY=""

die() { echo "ERROR: $*" >&2; exit 1; }
say() { echo "$*" >&2; }
rule() { echo "" >&2; echo "════════ $* ════════" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --deployment-env) DEPLOYMENT_ENV_NAME="${2:-}"; shift 2 ;;
    --version)        VERSION="${2:-}"; shift 2 ;;
    --from)           FROM="${2:-}"; shift 2 ;;
    --to)             TO="${2:-}"; shift 2 ;;
    --only)           ONLY="${2:-}"; shift 2 ;;
    --yes)            AUTO_YES=true; shift ;;
    --plan)           PLAN=true; shift ;;
    -h|--help)        sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)                die "unknown argument '$1' (see --help)." ;;
  esac
done

[ -n "$DEPLOYMENT_ENV_NAME" ] || die "--deployment-env is required (one of: $(jq -r 'keys[] | select(startswith("_") | not)' "$ENVS_JSON" | tr '\n' ' '))."

contains() { local n="$1"; shift; for e in "$@"; do [ "$e" = "$n" ] && return 0; done; return 1; }
contains "$DEPLOYMENT_ENV_NAME" "${STEPS[@]}" >/dev/null 2>&1 || true

for f in "$FROM" "$TO" "$ONLY"; do
  [ -z "$f" ] || contains "$f" "${STEPS[@]}" || die "unknown step '$f' (one of: ${STEPS[*]})."
done

# ---------- Step selection ----------

selected=()
if [ -n "$ONLY" ]; then
  selected=("$ONLY")
else
  started=false
  for s in "${STEPS[@]}"; do
    [ -n "$FROM" ] && [ "$s" != "$FROM" ] && [ "$started" = false ] && continue
    started=true
    selected+=("$s")
    [ -n "$TO" ] && [ "$s" = "$TO" ] && break
  done
fi
# preflight is never skipped: every later step assumes its guards passed.
contains preflight "${selected[@]}" || selected=(preflight "${selected[@]}")

# ---------- Gate ----------

# Typing the env name back is the gate. It is the same shape the deploy steps already use, and it
# makes the target explicit at the moment of consent rather than in a flag scrolled off the screen.
gate() {
  local step="$1" what="$2"
  say ""
  say "  About to: ${what}"
  if [ "$AUTO_YES" = true ] && ! contains "$step" "${UNSKIPPABLE[@]}"; then
    say "  --yes: proceeding without confirmation."
    return 0
  fi
  if [ "$AUTO_YES" = true ]; then
    say "  --yes does not cover this step — it is not recoverable."
  fi
  local reply
  read -r -p "  Type '${DEPLOYMENT_ENV_NAME}' to proceed (anything else aborts): " reply
  [ "$reply" = "$DEPLOYMENT_ENV_NAME" ] || die "aborted at '${step}' (got '${reply}')."
}

run_step() { contains "$1" "${selected[@]}"; }

# ══════════════════════════════════════════════════════════════════════════════
#  preflight
# ══════════════════════════════════════════════════════════════════════════════

rule "preflight"

for t in aws terraform jq node; do
  command -v "$t" >/dev/null 2>&1 || die "'$t' not found on PATH."
done
# forge/cast are only needed from shared-l1 onward, so they are checked but not fatal before then.
if ! command -v forge >/dev/null 2>&1; then
  if run_step shared-l1 || run_step version; then
    die "'forge' not found on PATH, and the selected steps broadcast with it."
  fi
  say "  note: forge not on PATH (not needed for the selected steps)."
fi

[ -f "$ENVS_JSON" ] || die "missing $ENVS_JSON."
ACCOUNT_ID="$(jq -re --arg e "$DEPLOYMENT_ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || die "no entry for '${DEPLOYMENT_ENV_NAME}' in infra/envs.json."
AWS_REGION="$(jq -re --arg e "$DEPLOYMENT_ENV_NAME" '.[$e].region' "$ENVS_JSON")"
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION"

# Placeholders fail here rather than four steps in, at `terraform apply`, after a key exists.
#
# envs.json holds every env, so it is checked through its own entry rather than by grepping the file
# — an unfilled prod account id is not this env's problem and must not block it.
PLACEHOLDERS=""
jq -re --arg e "$DEPLOYMENT_ENV_NAME" '.[$e] | tostring' "$ENVS_JSON" | grep -q 'REPLACE_WITH' \
  && PLACEHOLDERS="${ENVS_JSON} (the '${DEPLOYMENT_ENV_NAME}' entry)"
for f in \
  "$INFRA_DIR/bootstrap/deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars" \
  "$INFRA_DIR/keys/deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars" \
  "$INFRA_DIR/keys/keys/${DEPLOYMENT_ENV_NAME}.keys.yaml"
do
  [ -f "$f" ] || continue
  grep -q 'REPLACE_WITH' "$f" && PLACEHOLDERS="${PLACEHOLDERS}${PLACEHOLDERS:+$'\n'}${f}"
done
if [ -n "$PLACEHOLDERS" ]; then
  say "  Unfilled placeholders in:"
  echo "$PLACEHOLDERS" | sed 's|^|    |' >&2
  say ""
  say "  These are account-level facts nobody can derive: the account id, the org id, the key"
  say "  provisioning/admin role ARNs, and the Identity Center permission-set role. The keys root"
  say "  fails at plan rather than minting a key nobody can administer, so they are prerequisites."
  die "fill the placeholders above, then re-run."
fi

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but envs.json puts '${DEPLOYMENT_ENV_NAME}' in ${ACCOUNT_ID}."

# The two roots this script applies mutate IAM and mint KMS keys, so admin is required. Checked by
# behaviour rather than by policy name: an SSO admin session and the deploy role differ here.
if ! aws iam get-account-summary >/dev/null 2>&1; then
  say "  warning: this identity cannot read IAM. bootstrap and keys need SSO admin, not oxide-deploy."
fi

if (run_step version || run_step seed-version) && [ -z "$VERSION" ]; then
  die "--version is required for the '${DEPLOYMENT_ENV_NAME}' version steps (e.g. --version v1)."
fi

# Every root stores state in this bucket, and no root creates it — scripts/state-backend.sh does,
# which is what lets the bootstrap init against S3 on a fresh account and lets a teardown destroy
# the bootstrap without destroying the thing holding its state.
#
# A run that resumes past `bootstrap` would otherwise fail inside `terraform init` with an S3 error
# that never names the cause, so it is created (or verified) here for every selection.
STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
if [ "$PLAN" = true ]; then
  aws s3api head-bucket --bucket "$STATE_BUCKET" >/dev/null 2>&1 \
    && say "  state backend: s3://${STATE_BUCKET} exists" \
    || say "  state backend: s3://${STATE_BUCKET} absent — a real run would create it"
else
  DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$SCRIPT_DIR/state-backend.sh"
fi

say "  env=${DEPLOYMENT_ENV_NAME} account=${ACCOUNT_ID} region=${AWS_REGION}${VERSION:+ version=${VERSION}}"
say "  identity: $(aws sts get-caller-identity --query Arn --output text)"
say "  steps: ${selected[*]}"

if [ "$PLAN" = true ]; then
  say ""
  say "--plan: preflight only. Nothing applied, nothing seeded, nothing broadcast."
  exit 0
fi

# ══════════════════════════════════════════════════════════════════════════════
#  bootstrap
# ══════════════════════════════════════════════════════════════════════════════

if run_step bootstrap; then
  rule "bootstrap — infra/bootstrap"
  say "  IAM roles (incl. oxide-deploy + its permissions boundary), the app CMK, ECR repos, the"
  say "  manifest + static-site buckets, the fleet Web ACL, and the shared SSM handles. Inits"
  say "  straight against S3 — preflight already made the backend."
  gate bootstrap "apply infra/bootstrap to ${ACCOUNT_ID}"
  DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$SCRIPT_DIR/bootstrap.sh" --yes
fi

# ══════════════════════════════════════════════════════════════════════════════
#  keys
# ══════════════════════════════════════════════════════════════════════════════

KEYS_DIR="$INFRA_DIR/keys"
DEPLOYER_ADDR_PARAM="/oxide/${DEPLOYMENT_ENV_NAME}/keys/deployer/address"
ssm_get() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text 2>/dev/null || true; }

if run_step keys; then
  rule "keys — infra/keys"
  say "  Mints this env's KMS signing keys from keys/${DEPLOYMENT_ENV_NAME}.keys.yaml and publishes"
  say "  their ARNs and addresses to /oxide/${DEPLOYMENT_ENV_NAME}/keys/<id>/*."
  say ""
  say "  NOT RECOVERABLE: a KMS key can only be *scheduled* for deletion, minimum 7 days, and a"
  say "  signing key is an Ethereum identity — a replacement is a new address. This root is"
  say "  deliberately separate from the bootstrap so a teardown leaves the keys standing."
  gate keys "mint KMS signing keys in ${ACCOUNT_ID}"

  ( cd "$KEYS_DIR" \
    && terraform init -input=false \
         -backend-config="bucket=oxide-infra-tfstate-${ACCOUNT_ID}" \
         -backend-config="key=oxide-infra/${DEPLOYMENT_ENV_NAME}/keys/terraform.tfstate" \
         -backend-config="region=${AWS_REGION}" \
    && terraform apply -input=false \
         -var-file="deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars" )
fi

# ══════════════════════════════════════════════════════════════════════════════
#  fund
# ══════════════════════════════════════════════════════════════════════════════

if run_step fund; then
  rule "fund — the deployer's L1 gas"
  DEPLOYER_ADDR="$(ssm_get "$DEPLOYER_ADDR_PARAM")"
  [ -n "$DEPLOYER_ADDR" ] \
    || die "${DEPLOYER_ADDR_PARAM} is unset — run the 'keys' step first."

  say "  The deployer is now the KMS key, and its address is a brand-new EOA holding nothing:"
  say ""
  say "      ${DEPLOYER_ADDR}"
  say ""
  say "  Every later step broadcasts from it. Fund it before continuing (a faucet, on testnets)."
  say "  The funding guards in shared-l1 and 01-l1 check this same address, so an unfunded run"
  say "  fails there instead — this gate just fails it earlier and says why."
  gate fund "confirm ${DEPLOYER_ADDR} is funded"
fi

# ══════════════════════════════════════════════════════════════════════════════
#  secrets
# ══════════════════════════════════════════════════════════════════════════════

if run_step secrets; then
  rule "secrets — the slots KMS does not own"
  say "  seed-secrets.sh prompts for the human-supplied values (L1 RPC URL, Etherscan key, …) and"
  say "  skips any slot whose key infra/keys now provisions and the deploy actually reads."
  say "  seed_deployment_env_keys generates the env-level EOAs that are still raw."
  gate secrets "seed Secrets Manager for ${DEPLOYMENT_ENV_NAME}"

  DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$SCRIPT_DIR/seed-secrets.sh"
  ( cd "$REPO_ROOT" && node yarn-project/scripts/dest/deploy/seed_deployment_env_keys.js \
      --deployment-env "$DEPLOYMENT_ENV_NAME" )
fi

# ══════════════════════════════════════════════════════════════════════════════
#  shared-l1
# ══════════════════════════════════════════════════════════════════════════════

if run_step shared-l1; then
  rule "shared-l1 — the version-independent L1 contracts"
  say "  Deploys the test token, CertManager, NitroValidator and records the price feed, then"
  say "  publishes them to /oxide/${DEPLOYMENT_ENV_NAME}/l1/*. 01-l1 reads all four."
  say ""
  say "  BROADCASTS REAL TRANSACTIONS, signed by the KMS deployer."
  gate shared-l1 "broadcast the shared L1 contracts on ${DEPLOYMENT_ENV_NAME}"
  DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$SCRIPT_DIR/shared-l1.sh" --yes
fi

# ══════════════════════════════════════════════════════════════════════════════
#  env
# ══════════════════════════════════════════════════════════════════════════════

if run_step env; then
  rule "env — deploy/deploy-deployment-env"
  say "  The environment's permanent pieces: the deployment-env L1 contracts, the resolver record,"
  say "  the service host. The profile trims the sequence — an env with doesEns=false skips 02-ens."
  say ""
  say "  BROADCASTS REAL TRANSACTIONS."
  gate env "run the deployment-env deploy for ${DEPLOYMENT_ENV_NAME}"
  "$REPO_ROOT/deploy/deploy-deployment-env" --deployment-env "$DEPLOYMENT_ENV_NAME"
fi

# ══════════════════════════════════════════════════════════════════════════════
#  seed-version
# ══════════════════════════════════════════════════════════════════════════════

if run_step seed-version; then
  rule "seed-version — the per-version inputs"
  say "  The values a version's deploy cannot discover: its Aztec node URL, the FPC beneficiary,"
  say "  and the relayer's L1 key. Idempotent — re-running is a no-op unless --force."
  say ""
  say "  This step is interactive: it prints the exact command and waits, because the node URL and"
  say "  the beneficiary are yours to choose and the relayer key has to be generated and funded."
  say ""
  say "      deploy/deploy seed --deployment-env ${DEPLOYMENT_ENV_NAME} --version ${VERSION} \\"
  say "        --aztec-node-url <url> --fpc-beneficiary 0x… --relayer-key 0x…"
  say ""
  gate seed-version "confirm the version inputs for ${VERSION} are seeded"
fi

# ══════════════════════════════════════════════════════════════════════════════
#  version
# ══════════════════════════════════════════════════════════════════════════════

if run_step version; then
  rule "version — deploy/deploy"
  say "  The per-version stack: L1 tuple, L2 contracts, the enclave fleet, registration, the"
  say "  relayer host, the resolver cutover and the subsidy funding."
  say ""
  say "  BROADCASTS REAL TRANSACTIONS and creates billable infrastructure."
  gate version "deploy version ${VERSION} on ${DEPLOYMENT_ENV_NAME}"
  "$REPO_ROOT/deploy/deploy" --deployment-env "$DEPLOYMENT_ENV_NAME" --version "$VERSION" --yes
fi

rule "done"
say "  Completed: ${selected[*]}"
if run_step version; then
  say "  '${DEPLOYMENT_ENV_NAME}' is up at version ${VERSION}."
else
  say "  Resume with: $0 --deployment-env ${DEPLOYMENT_ENV_NAME}${VERSION:+ --version ${VERSION}} --from <next step>"
fi
