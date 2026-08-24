#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../infra" && pwd)"
STACK_TOOL="$SCRIPT_DIR/util/terraform-stack.sh"

[ -n "${ENV_NAME:-}" ] || { echo "ERROR: ENV_NAME is not set — run this through ./oxide, which requires --env." >&2; exit 1; }
DEPLOYABLE="${DEPLOYABLE:-protocol}"
TF_PARALLELISM="${TF_PARALLELISM:-8}"
TF_STATE_CONCURRENCY="${TF_STATE_CONCURRENCY:-4}"
AUTO_YES=false
STATE_ONLY=false
ONLY_STACK=""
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
      [ "$#" -gt 0 ] || die "--tree needs a value (protocol, resolver, relayer or world)."
      DEPLOYABLE="$1"
      ;;
    --yes) AUTO_YES=true ;;
    --state-only) STATE_ONLY=true ;;
    --only)
      shift
      [ "$#" -gt 0 ] || die "--only needs a stack name."
      ONLY_STACK="$1"
      ;;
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

TREE_DIR="$INFRA_DIR/$DEPLOYABLE"
CONFIG_FILE="$TREE_DIR/deploy.yaml"

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
command -v jq >/dev/null 2>&1 || die "jq not found on PATH."
# Go yq v4 is required for strenv().
yq --version 2>/dev/null | grep -Eq 'mikefarah.*version v4\.' || die "yq (Go yq v4, mikefarah) not found on PATH."
[ -x "$STACK_TOOL" ] || die "stack helper is not executable: $STACK_TOOL"
[ -f "$CONFIG_FILE" ] || die "--tree must name a directory under infra/ with a deploy.yaml (got '${DEPLOYABLE}')."

BOOTSTRAP_JSON="$(yq -o=json -I=0 '.bootstrap' "$CONFIG_FILE")" \
  || die "invalid deploy config: $CONFIG_FILE"
LAYOUT="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '.layout')"
if [ "$STATE_ONLY" != true ] && [ "$LAYOUT" = "roots" ] && [ -z "$ONLY_STACK" ]; then
  die "--tree ${DEPLOYABLE} uses ordered roots; pass --only <stack>."
fi

ACCOUNT_ID="$(ENV_NAME="$ENV_NAME" yq -er '.environments[strenv(ENV_NAME)].aws.account_id' "$CONFIG_FILE")" \
  || die "no account_id for '${ENV_NAME}' in ${CONFIG_FILE}."
REGION="$(ENV_NAME="$ENV_NAME" yq -er '.environments[strenv(ENV_NAME)].aws.region' "$CONFIG_FILE")" \
  || die "no region for '${ENV_NAME}' in ${CONFIG_FILE}."
EPHEMERAL="$(ENV_NAME="$ENV_NAME" yq -r '.environments[strenv(ENV_NAME)].bootstrap.ephemeral // false' "$CONFIG_FILE")"

if [ "$BOOTSTRAP_ACTION" = "destroy" ] && [ "$EPHEMERAL" != "true" ]; then
  die "automated destroy is limited to environments with ephemeral: true in deploy.yaml."
fi
[ "$STATE_ONLY" != true ] || [ "$BOOTSTRAP_ACTION" = "apply" ] \
  || die "--state-only supports apply only; the shared state bucket is retained on destroy."

export AWS_REGION="$REGION"
export DEPLOYABLE
export TF_PARALLELISM
export TF_STATE_CONCURRENCY

# Terraform's provider plugin cache is not concurrency-safe, and a wave runs its stacks' inits in
# parallel. Children inherit the unset. A plugin_cache_dir in a CLI config file would still apply —
# don't add one.
unset TF_PLUGIN_CACHE_DIR

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${CONFIG_FILE} puts ${ENV_NAME} in ${ACCOUNT_ID}."

export OXIDE_VERIFIED_ACCOUNT="$ACTUAL_ACCOUNT"

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"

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
  tree                  : ${DEPLOYABLE}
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

WAVE_COUNT="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r --arg a "$BOOTSTRAP_ACTION" '.[$a] | length')"
[ "$WAVE_COUNT" -gt 0 ] || die "no ${BOOTSTRAP_ACTION} waves declared in ${CONFIG_FILE}."

if [ -n "$ONLY_STACK" ]; then
  printf '%s\n' "$BOOTSTRAP_JSON" | jq -e --arg a "$BOOTSTRAP_ACTION" --arg s "$ONLY_STACK" \
    '[.[$a][].stacks[]] | index($s)' >/dev/null \
    || die "--only ${ONLY_STACK}: no such stack in the ${BOOTSTRAP_ACTION} waves of ${CONFIG_FILE}."
fi

for i in $(seq 0 $((WAVE_COUNT - 1))); do
  WAVE_NAME="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r --arg a "$BOOTSTRAP_ACTION" --argjson i "$i" '.[$a][$i].name')"
  # shellcheck disable=SC2207  # stack ids are [a-z0-9-]; word splitting is what we want here.
  WAVE_STACKS=($(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r --arg a "$BOOTSTRAP_ACTION" --argjson i "$i" '.[$a][$i].stacks[]'))
  if [ -n "$ONLY_STACK" ]; then
    # shellcheck disable=SC2207
    WAVE_STACKS=($(printf '%s\n' "${WAVE_STACKS[@]}" | grep -Fx "$ONLY_STACK" || true))
    [ "${#WAVE_STACKS[@]}" -gt 0 ] || continue
  fi
  if [ "$BOOTSTRAP_ACTION" = "apply" ]; then
    run_apply_wave "$WAVE_NAME" "${WAVE_STACKS[@]}"
  else
    run_destroy_wave "$WAVE_NAME" "${WAVE_STACKS[@]}"
  fi
done

STATE_PREFIX="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '.state_key_prefix')"
AFTER="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r --arg a "after_${BOOTSTRAP_ACTION}" '.[$a] // ""')"

cat <<EOF

${DEPLOYABLE} bootstrap ${BOOTSTRAP_ACTION} complete for '${ENV_NAME}'.

Each root has its own backend key under:
  s3://${STATE_BUCKET}/${STATE_PREFIX}/${ENV_NAME}/

${AFTER}
EOF
