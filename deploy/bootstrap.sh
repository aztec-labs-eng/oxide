#!/usr/bin/env bash
#
# Hand-run orchestration for a split Terraform bootstrap.
#
# This script is intentionally local-only: every apply runs under the operator's
# SSO Admin session. It applies prerequisite waves in order and runs independent
# states in a wave concurrently. Each wave is planned only after the preceding
# wave has applied, so data-source reads cannot be captured before their
# producers exist.
#
# Usage:
#   deploy/bootstrap.sh [apply] [--yes] [--state-only] [--tree oxide|resolver|relayer]
#   deploy/bootstrap.sh destroy [--yes] [--tree oxide|resolver|relayer]
#
# The three trees are separate bootstraps of the same account, one directory
# each under infra/: `oxide` brings up the protocol, `resolver` the resolver and
# account-service in front of it, and `relayer` the per-version relayer's
# substrate. Each reads its own envs.json and takes the ones before it as given.
#
# Environment overrides:
#   ENV_NAME  env to operate on (default: dev)
#   OXIDE_TREE           tree to operate on, same values as --tree (default: oxide)
#   AWS_PROFILE          AWS profile / SSO session (default: inherited)
#   TF_PARALLELISM       Terraform graph concurrency per state (default: 8)
#   TF_STATE_CONCURRENCY number of state operations run together (default: 4)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../infra" && pwd)"
STACK_TOOL="$SCRIPT_DIR/util/terraform-stack.sh"

ENV_NAME="${ENV_NAME:-dev}"
OXIDE_TREE="${OXIDE_TREE:-oxide}"
TF_PARALLELISM="${TF_PARALLELISM:-8}"
TF_STATE_CONCURRENCY="${TF_STATE_CONCURRENCY:-4}"
AUTO_YES=false
STATE_ONLY=false
BOOTSTRAP_ACTION=apply

usage() {
  sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    apply|destroy) BOOTSTRAP_ACTION="$1" ;;
    --tree)
      shift
      [ "$#" -gt 0 ] || die "--tree needs a value (oxide, resolver or relayer)."
      OXIDE_TREE="$1"
      ;;
    --yes) AUTO_YES=true ;;
    --state-only) STATE_ONLY=true ;;
    -h|--help)
      usage
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

is_positive_integer() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) [ "$1" -gt 0 ] ;;
  esac
}

is_positive_integer "$TF_PARALLELISM" \
  || die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')."
is_positive_integer "$TF_STATE_CONCURRENCY" \
  || die "TF_STATE_CONCURRENCY must be a positive integer (got '${TF_STATE_CONCURRENCY}')."

# A tree is a directory under infra/ whose bootstrap carries a waves.json. Adding a fourth is that
# directory and that file, not an edit here.
TREE_DIR="$INFRA_DIR/$OXIDE_TREE"
BOOTSTRAP_DIR="$TREE_DIR/bootstrap"
WAVES_JSON="$BOOTSTRAP_DIR/waves.json"
[ -f "$WAVES_JSON" ] || die "--tree must name a directory under infra/ with a bootstrap/waves.json (got '${OXIDE_TREE}')."
TFVARS="$BOOTSTRAP_DIR/envs/${ENV_NAME}.tfvars"
ENVS_JSON="$TREE_DIR/envs.json"

tfvar() {
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*$/\1/p" "$TFVARS" \
    | head -1
}

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
command -v jq >/dev/null 2>&1 || die "jq not found on PATH."
[ -x "$STACK_TOOL" ] || die "stack helper is not executable: $STACK_TOOL"
[ -f "$TFVARS" ] || die "tfvars not found: $TFVARS"
[ -f "$ENVS_JSON" ] || die "envs.json not found: $ENVS_JSON"

# Account and region come from envs.json, the one file every root reads. The tfvars carry only the
# settings the bootstrap alone has.
ACCOUNT_ID="$(jq -re --arg e "$ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || die "no account_id for '${ENV_NAME}' in ${ENVS_JSON}."
REGION="$(jq -re --arg e "$ENV_NAME" '.[$e].region' "$ENVS_JSON")" \
  || die "no region for '${ENV_NAME}' in ${ENVS_JSON}."
EPHEMERAL="$(tfvar ephemeral)"

if [ "$BOOTSTRAP_ACTION" = "destroy" ] && [ "$EPHEMERAL" != "true" ]; then
  die "automated destroy is limited to tfvars with ephemeral = true."
fi
[ "$STATE_ONLY" != true ] || [ "$BOOTSTRAP_ACTION" = "apply" ] \
  || die "--state-only supports apply only; the shared state bucket is retained on destroy."

export AWS_REGION="$REGION"
export OXIDE_TREE
export TF_PARALLELISM
export TF_STATE_CONCURRENCY

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${ENVS_JSON} puts ${ENV_NAME} in ${ACCOUNT_ID}."

# Child stack operations inherit this verified identity, avoiding repeated STS
# calls when a wave runs several roots concurrently. terraform-stack.sh still
# performs the same guard when invoked directly.
export OXIDE_VERIFIED_ACCOUNT="$ACTUAL_ACCOUNT"

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"

# The backend must exist before Terraform can initialize. Keep this deliberately
# small and out of Terraform: create it once, then converge the safety settings
# on every bootstrap invocation. The environment graph creates it through a
# singleton state-only node before starting the three trees. Standalone tree
# invocations remain self-contained, and concurrent manual calls are safe: a
# losing create is accepted only after a second head proves the desired bucket
# now exists. All roots use S3-native lockfiles.
ensure_state_bucket() {
  if aws s3api head-bucket --bucket "$STATE_BUCKET" --region "$REGION" >/dev/null 2>&1; then
    echo "state bucket ${STATE_BUCKET}: exists"
  else
    [ "$BOOTSTRAP_ACTION" != "destroy" ] \
      || die "state bucket ${STATE_BUCKET} is missing; there is no remote state to destroy."
    echo "state bucket ${STATE_BUCKET}: creating"
    local -a create_args=(--bucket "$STATE_BUCKET" --region "$REGION")
    if [ "$REGION" = "us-east-1" ]; then
      :
    else
      create_args+=(--create-bucket-configuration "LocationConstraint=${REGION}")
    fi
    if aws s3api create-bucket "${create_args[@]}" >/dev/null 2>&1; then
      echo "state bucket ${STATE_BUCKET}: created"
    elif aws s3api head-bucket --bucket "$STATE_BUCKET" --region "$REGION" >/dev/null 2>&1; then
      echo "state bucket ${STATE_BUCKET}: another bootstrap created it"
    else
      die "state bucket ${STATE_BUCKET} creation failed and it still does not exist."
    fi
  fi

  if [ "$BOOTSTRAP_ACTION" = "destroy" ]; then
    return 0
  fi

  aws s3api put-public-access-block \
    --bucket "$STATE_BUCKET" \
    --region "$REGION" \
    --public-access-block-configuration \
      'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'
  aws s3api put-bucket-ownership-controls \
    --bucket "$STATE_BUCKET" \
    --region "$REGION" \
    --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
  aws s3api put-bucket-versioning \
    --bucket "$STATE_BUCKET" \
    --region "$REGION" \
    --versioning-configuration 'Status=Enabled'
  aws s3api put-bucket-encryption \
    --bucket "$STATE_BUCKET" \
    --region "$REGION" \
    --server-side-encryption-configuration \
      '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
}

ensure_state_bucket

if [ "$STATE_ONLY" = true ]; then
  cat <<EOF

Shared Terraform state is ready for '${ENV_NAME}':
  s3://${STATE_BUCKET}/

EOF
  exit 0
fi

cat <<EOF

oxide split bootstrap
  tree                  : ${OXIDE_TREE}
  action                : ${BOOTSTRAP_ACTION}
  env                   : ${ENV_NAME}
  account               : ${ACTUAL_ACCOUNT}
  region                : ${REGION}
  terraform             : $(terraform version | head -1)
  per-state parallelism : ${TF_PARALLELISM}
  concurrent states     : ${TF_STATE_CONCURRENCY}

EOF

wait_batch() {
  local rc=0
  local pid

  for pid in "$@"; do
    if ! wait "$pid"; then
      rc=1
    fi
  done

  return "$rc"
}

run_stack_action() {
  local action="$1"
  local stack="$2"

  if [ "$action" = "apply" ] || [ "$action" = "destroy" ]; then
    ENV_NAME="$ENV_NAME" "$STACK_TOOL" "$action" "$stack" --yes
  else
    ENV_NAME="$ENV_NAME" "$STACK_TOOL" "$action" "$stack"
  fi
}

prefix_stack_output() {
  local stack="$1"
  local prefix="[${stack}]"
  local line

  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$prefix"*) printf '%s\n' "$line" ;;
      *) printf '%s %s\n' "$prefix" "$line" ;;
    esac
  done
}

# Run one action over a wave, in batches compatible with the older Bash shipped
# by macOS (no wait -n dependency).
run_bounded() {
  local action="$1"
  shift

  local stack
  local rc=0
  local -a pids=()

  for stack in "$@"; do
    run_stack_action "$action" "$stack" 2>&1 | prefix_stack_output "$stack" &
    pids+=("$!")

    if [ "${#pids[@]}" -ge "$TF_STATE_CONCURRENCY" ]; then
      wait_batch "${pids[@]}" || rc=1
      pids=()
    fi
  done

  if [ "${#pids[@]}" -gt 0 ]; then
    wait_batch "${pids[@]}" || rc=1
  fi

  return "$rc"
}

confirm_wave() {
  local action="$1"
  shift
  local wave_name="$1"
  shift

  if [ "$AUTO_YES" = true ]; then
    return
  fi

  local reply
  echo
  echo "Plans are ready for ${wave_name}: $*"
  if [ "$action" = "destroy" ]; then
    read -r -p "Destroy this wave in account ${ACTUAL_ACCOUNT}? Type 'destroy ${ENV_NAME}' to proceed: " reply
    [ "$reply" = "destroy ${ENV_NAME}" ] \
      || die "aborted before ${wave_name} (got '${reply}'). Earlier destroy waves, if any, remain destroyed."
  else
    read -r -p "Apply this wave to account ${ACTUAL_ACCOUNT}? Type '${ENV_NAME}' to proceed: " reply
    [ "$reply" = "$ENV_NAME" ] \
      || die "aborted before ${wave_name} (got '${reply}'). Earlier waves, if any, remain applied."
  fi
}

run_apply_wave() {
  local wave_name="$1"
  shift
  local -a stacks=("$@")

  echo
  echo "== ${wave_name}: plan =="
  run_bounded plan "${stacks[@]}" \
    || die "${wave_name} planning failed; no state in this wave was applied."

  confirm_wave apply "$wave_name" "${stacks[@]}"

  echo
  echo "== ${wave_name}: apply =="
  run_bounded apply "${stacks[@]}" \
    || die "${wave_name} apply failed. Some independent states in the wave may have completed; inspect them before retrying."
}

run_destroy_wave() {
  local wave_name="$1"
  shift
  local -a stacks=("$@")

  echo
  echo "== ${wave_name}: destroy plan =="
  run_bounded destroy-plan "${stacks[@]}" \
    || die "${wave_name} destroy planning failed; no state in this wave was destroyed."

  confirm_wave destroy "$wave_name" "${stacks[@]}"

  echo
  echo "== ${wave_name}: destroy =="
  run_bounded destroy "${stacks[@]}" \
    || die "${wave_name} destroy failed. Some independent states in the wave may have completed; inspect them before retrying."
}

# ---------- Run the tree's waves ----------
#
# The order, and which roots share a wave, are data: infra/<tree>/bootstrap/waves.json, which
# terraform-stack.sh reads too. Apply runs it forwards, destroy runs the tree's own destroy list —
# which is not the apply list reversed, because a root that must never be torn down is left out of it
# rather than flagged, and the omission is meant to be readable.
WAVE_COUNT="$(jq -r --arg a "$BOOTSTRAP_ACTION" '.[$a] | length' "$WAVES_JSON")"
[ "$WAVE_COUNT" -gt 0 ] || die "no ${BOOTSTRAP_ACTION} waves declared in ${WAVES_JSON}."

for i in $(seq 0 $((WAVE_COUNT - 1))); do
  WAVE_NAME="$(jq -r --arg a "$BOOTSTRAP_ACTION" --argjson i "$i" '.[$a][$i].name' "$WAVES_JSON")"
  # shellcheck disable=SC2207  # stack ids are [a-z0-9-]; word splitting is what we want here.
  WAVE_STACKS=($(jq -r --arg a "$BOOTSTRAP_ACTION" --argjson i "$i" '.[$a][$i].stacks[]' "$WAVES_JSON"))
  if [ "$BOOTSTRAP_ACTION" = "apply" ]; then
    run_apply_wave "$WAVE_NAME" "${WAVE_STACKS[@]}"
  else
    run_destroy_wave "$WAVE_NAME" "${WAVE_STACKS[@]}"
  fi
done

STATE_PREFIX="$(jq -r '.state_key_prefix' "$WAVES_JSON")"
AFTER="$(jq -r --arg a "after_${BOOTSTRAP_ACTION}" '.[$a] // ""' "$WAVES_JSON")"

cat <<EOF

${OXIDE_TREE} bootstrap ${BOOTSTRAP_ACTION} complete for '${ENV_NAME}'.

Each root has its own backend key under:
  s3://${STATE_BUCKET}/${STATE_PREFIX}/${ENV_NAME}/

${AFTER}
EOF
