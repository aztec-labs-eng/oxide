#!/usr/bin/env bash
#
# Hand-run orchestration for the split oxide-infra Terraform bootstrap.
#
# This script is intentionally local-only: every apply runs under the operator's
# SSO Admin session. It applies prerequisite waves in order and runs independent
# states in a wave concurrently. Each wave is planned only after the preceding
# wave has applied, so data-source reads cannot be captured before their
# producers exist.
#
# Usage:
#   scripts/bootstrap.sh [apply] [--yes]
#   scripts/bootstrap.sh destroy [--yes]
#
# Environment overrides:
#   DEPLOYMENT_ENV_NAME  deployment env to operate on (default: dev)
#   AWS_PROFILE          AWS profile / SSO session (default: inherited)
#   TF_PARALLELISM       Terraform graph concurrency per state (default: 8)
#   TF_STATE_CONCURRENCY number of state operations run together (default: 4)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BOOTSTRAP_DIR="$REPO_ROOT/bootstrap"
STACK_TOOL="$SCRIPT_DIR/terraform-stack.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
TF_PARALLELISM="${TF_PARALLELISM:-8}"
TF_STATE_CONCURRENCY="${TF_STATE_CONCURRENCY:-4}"
AUTO_YES=false
BOOTSTRAP_ACTION=apply

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    apply|destroy) BOOTSTRAP_ACTION="$1" ;;
    --yes) AUTO_YES=true ;;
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

TFVARS="$BOOTSTRAP_DIR/deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars"

tfvar() {
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*$/\1/p" "$TFVARS" \
    | head -1
}

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
[ -x "$STACK_TOOL" ] || die "stack helper is not executable: $STACK_TOOL"
[ -f "$TFVARS" ] || die "tfvars not found: $TFVARS"

ACCOUNT_ID="$(tfvar account_id)"
REGION="$(tfvar region)"
EC2_KEY="$(tfvar ec2_key_name)"
EPHEMERAL="$(tfvar ephemeral)"

[ -n "$ACCOUNT_ID" ] || die "could not read account_id from $TFVARS"
[ -n "$REGION" ] || die "could not read region from $TFVARS"
[ -n "$EC2_KEY" ] || die "could not read ec2_key_name from $TFVARS"

if [ "$BOOTSTRAP_ACTION" = "destroy" ] && [ "$EPHEMERAL" != "true" ]; then
  die "automated destroy is limited to tfvars with ephemeral = true."
fi

export AWS_REGION="$REGION"
export TF_PARALLELISM
export TF_STATE_CONCURRENCY

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${TFVARS} targets ${ACCOUNT_ID}."

# Child stack operations inherit this verified identity, avoiding repeated STS
# calls when a wave runs several roots concurrently. terraform-stack.sh still
# performs the same guard when invoked directly.
export OXIDE_VERIFIED_ACCOUNT="$ACTUAL_ACCOUNT"

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"

# The backend must exist before Terraform can initialize. Keep this deliberately
# small and out of Terraform: create it once, then converge the safety settings
# on every bootstrap invocation. All Terraform roots use S3-native lockfiles.
ensure_state_bucket() {
  if aws s3api head-bucket --bucket "$STATE_BUCKET" --region "$REGION" >/dev/null 2>&1; then
    echo "state bucket ${STATE_BUCKET}: exists"
  else
    [ "$BOOTSTRAP_ACTION" != "destroy" ] \
      || die "state bucket ${STATE_BUCKET} is missing; there is no remote state to destroy."
    echo "state bucket ${STATE_BUCKET}: creating"
    if [ "$REGION" = "us-east-1" ]; then
      aws s3api create-bucket --bucket "$STATE_BUCKET" --region "$REGION" >/dev/null
    else
      aws s3api create-bucket \
        --bucket "$STATE_BUCKET" \
        --region "$REGION" \
        --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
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

cat <<EOF

oxide-infra split bootstrap
  action                : ${BOOTSTRAP_ACTION}
  env                   : ${DEPLOYMENT_ENV_NAME}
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
    DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$STACK_TOOL" "$action" "$stack" --yes
  else
    DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$STACK_TOOL" "$action" "$stack"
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
    read -r -p "Destroy this wave in account ${ACTUAL_ACCOUNT}? Type 'destroy ${DEPLOYMENT_ENV_NAME}' to proceed: " reply
    [ "$reply" = "destroy ${DEPLOYMENT_ENV_NAME}" ] \
      || die "aborted before ${wave_name} (got '${reply}'). Earlier destroy waves, if any, remain destroyed."
  else
    read -r -p "Apply this wave to account ${ACTUAL_ACCOUNT}? Type '${DEPLOYMENT_ENV_NAME}' to proceed: " reply
    [ "$reply" = "$DEPLOYMENT_ENV_NAME" ] \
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

if [ "$BOOTSTRAP_ACTION" = "apply" ]; then
  # The bucket already exists, so this root starts directly on remote state and
  # creates only the plan-only CI identity.
  run_apply_wave "wave 00 (backend access)" \
    00-backend

  run_apply_wave "wave 10 (shared core)" \
    10-core

  # These roots consume core through data sources but have no links to one another.
  run_apply_wave "wave 20 (independent platform branches)" \
    20-platform \
    20-tee-fleet \
    20-tee-ami \
    20-resolver

  # Both tails depend on wave 20, but neither depends on the other.
  run_apply_wave "wave 30 (observability and access)" \
    30-observability \
    30-access

  cat <<EOF

Bootstrap apply complete for '${DEPLOYMENT_ENV_NAME}'.

Every stack now has an independent backend key under:
  s3://oxide-infra-tfstate-${ACCOUNT_ID}/oxide-infra/${DEPLOYMENT_ENV_NAME}/<stack>.tfstate

Secret values and the deployment-env manifest remain operator-owned and must be
seeded out of band as documented in infra/bootstrap/README.md.
EOF
else
  # Consumers must disappear before their producers so every destroy plan can
  # still resolve its cross-state AWS/SSM data sources.
  run_destroy_wave "wave 30 (observability and access)" \
    30-observability \
    30-access

  run_destroy_wave "wave 20 (independent platform branches)" \
    20-platform \
    20-tee-fleet \
    20-tee-ami \
    20-resolver

  run_destroy_wave "wave 10 (shared core)" \
    10-core

  run_destroy_wave "wave 00 (backend access)" \
    00-backend

  cat <<EOF

Bootstrap destroy complete for '${DEPLOYMENT_ENV_NAME}'.

The state bucket and empty per-stack state records were intentionally retained:
  s3://oxide-infra-tfstate-${ACCOUNT_ID}/oxide-infra/${DEPLOYMENT_ENV_NAME}/
EOF
fi
