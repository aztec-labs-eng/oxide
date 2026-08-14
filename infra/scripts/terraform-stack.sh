#!/usr/bin/env bash
#
# Plan, apply, or destroy one root in the split oxide-infra bootstrap.
#
# Usage:
#   scripts/terraform-stack.sh plan  <stack>
#   scripts/terraform-stack.sh apply <stack> [--yes]
#   scripts/terraform-stack.sh destroy-plan <stack>
#   scripts/terraform-stack.sh destroy      <stack> [--yes]
#
# Direct apply/destroy operations require a typed deployment-env confirmation
# unless --yes is supplied. bootstrap.sh supplies --yes only after confirming
# the complete wave.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BOOTSTRAP_DIR="$REPO_ROOT/bootstrap"
STACKS_DIR="$BOOTSTRAP_DIR/stacks"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
TF_PARALLELISM="${TF_PARALLELISM:-8}"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
}

[ "$#" -ge 2 ] || {
  usage >&2
  exit 2
}

ACTION="$1"
STACK="$2"
shift 2

AUTO_YES=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) AUTO_YES=true ;;
    -h|--help)
      usage
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

case "$ACTION" in
  plan|apply|destroy-plan|destroy) ;;
  *) die "action must be 'plan', 'apply', 'destroy-plan', or 'destroy' (got '${ACTION}')." ;;
esac

case "$STACK" in
  00-backend|10-core|20-platform|20-tee-fleet|20-tee-ami|20-resolver|30-observability|30-access) ;;
  *) die "unknown stack: $STACK" ;;
esac

case "$TF_PARALLELISM" in
  ''|*[!0-9]*) die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')." ;;
  *) [ "$TF_PARALLELISM" -gt 0 ] \
       || die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')." ;;
esac

TFVARS="$BOOTSTRAP_DIR/deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars"
STACK_DIR="$STACKS_DIR/$STACK"
PLAN_FILE="$STACK_DIR/tfplan"
DESTROY_PLAN_FILE="$STACK_DIR/tfplan.destroy"

tfvar() {
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*$/\1/p" "$TFVARS" \
    | head -1
}

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
[ -f "$TFVARS" ] || die "tfvars not found: $TFVARS"
[ -d "$STACK_DIR" ] || die "stack root not found: $STACK_DIR"

ACCOUNT_ID="$(tfvar account_id)"
REGION="$(tfvar region)"
EC2_KEY="$(tfvar ec2_key_name)"
EPHEMERAL="$(tfvar ephemeral)"

[ -n "$ACCOUNT_ID" ] || die "could not read account_id from $TFVARS"
[ -n "$REGION" ] || die "could not read region from $TFVARS"
[ -n "$EC2_KEY" ] || die "could not read ec2_key_name from $TFVARS"

if { [ "$ACTION" = "destroy-plan" ] || [ "$ACTION" = "destroy" ]; } \
  && [ "$EPHEMERAL" != "true" ]; then
  die "automated destroy is limited to tfvars with ephemeral = true."
fi

export AWS_REGION="$REGION"

if [ "${OXIDE_VERIFIED_ACCOUNT:-}" = "$ACCOUNT_ID" ]; then
  ACTUAL_ACCOUNT="$OXIDE_VERIFIED_ACCOUNT"
else
  ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
    || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
fi
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${TFVARS} targets ${ACCOUNT_ID}."

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
STATE_KEY="oxide-infra/${DEPLOYMENT_ENV_NAME}/${STACK}.tfstate"

BACKEND_ARGS=(
  -backend-config="bucket=${STATE_BUCKET}"
  -backend-config="key=${STATE_KEY}"
  -backend-config="region=${REGION}"
  -backend-config="encrypt=true"
  -backend-config="use_lockfile=true"
)

init_remote() {
  aws s3api head-bucket --bucket "$STATE_BUCKET" >/dev/null 2>&1 \
    || die "state bucket ${STATE_BUCKET} does not exist or is not accessible; run infra/scripts/bootstrap.sh first."
  (
    cd "$STACK_DIR"
    terraform init -input=false -reconfigure "${BACKEND_ARGS[@]}" >/dev/null
  )
}

confirm_direct_action() {
  local verb="$1"

  if [ "$AUTO_YES" = true ]; then
    return
  fi

  local reply
  if [ "$verb" = "destroy" ]; then
    read -r -p "Destroy ${STACK} in account ${ACTUAL_ACCOUNT}? Type 'destroy ${DEPLOYMENT_ENV_NAME}' to proceed: " reply
    [ "$reply" = "destroy ${DEPLOYMENT_ENV_NAME}" ] || die "aborted (got '${reply}')."
  else
    read -r -p "Apply ${STACK} to account ${ACTUAL_ACCOUNT}? Type '${DEPLOYMENT_ENV_NAME}' to proceed: " reply
    [ "$reply" = "$DEPLOYMENT_ENV_NAME" ] || die "aborted (got '${reply}')."
  fi
}

ensure_ec2_key_pair() {
  # Only the platform state creates launch templates that directly reference the
  # operator-managed EC2 key pair. Keep the old bootstrap behavior at its apply
  # boundary so planning remains read-only.
  if [ "$STACK" != "20-platform" ]; then
    return 0
  fi

  if aws ec2 describe-key-pairs --key-names "$EC2_KEY" >/dev/null 2>&1; then
    echo "[$STACK] key pair ${EC2_KEY}: exists"
    return
  fi

  local pem="$HOME/.ssh/${EC2_KEY}.pem"
  [ ! -e "$pem" ] \
    || die "key pair ${EC2_KEY} is missing in AWS but ${pem} already exists locally; resolve by hand to avoid clobbering it."

  mkdir -p "$HOME/.ssh"
  aws ec2 create-key-pair \
    --key-name "$EC2_KEY" \
    --tag-specifications "ResourceType=key-pair,Tags=[{Key=oxide:bootstrap-owned,Value=true},{Key=oxide:deployment-env,Value=${DEPLOYMENT_ENV_NAME}}]" \
    --query KeyMaterial \
    --output text > "$pem"
  chmod 600 "$pem"
  echo "[$STACK] key pair ${EC2_KEY}: created, private key at ${pem}"
}

remove_owned_ec2_key_pair() {
  [ "$STACK" = "20-platform" ] || return 0

  local owned_count
  owned_count="$(aws ec2 describe-key-pairs \
    --key-names "$EC2_KEY" \
    --filters \
      "Name=tag:oxide:bootstrap-owned,Values=true" \
      "Name=tag:oxide:deployment-env,Values=${DEPLOYMENT_ENV_NAME}" \
    --query 'length(KeyPairs)' \
    --output text 2>/dev/null || true)"

  if [ "$owned_count" != "1" ]; then
    echo "[$STACK] key pair ${EC2_KEY}: absent or not bootstrap-owned; preserving"
    return 0
  fi

  aws ec2 delete-key-pair --key-name "$EC2_KEY"
  echo "[$STACK] key pair ${EC2_KEY}: deleted"

  local pem="$HOME/.ssh/${EC2_KEY}.pem"
  if [ -f "$pem" ]; then
    local backup
    backup="${pem}.destroyed.$(date -u +%Y%m%dT%H%M%SZ)"
    mv "$pem" "$backup"
    echo "[$STACK] local private key retained at ${backup}"
  fi
}

case "$ACTION" in
  plan)
    # A failed re-plan must never leave an older saved plan eligible for apply.
    rm -f "$PLAN_FILE"
    echo "[$STACK] init (${STATE_KEY})"
    init_remote
    echo "[$STACK] plan (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform plan \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        -var-file="$TFVARS" \
        -out="$PLAN_FILE"
    ); then
      rm -f "$PLAN_FILE"
      die "plan failed for $STACK."
    fi
    ;;

  apply)
    [ -f "$PLAN_FILE" ] || die "saved plan not found for $STACK; run plan first."

    confirm_direct_action apply
    ensure_ec2_key_pair

    echo "[$STACK] apply (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform apply \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        "$PLAN_FILE"
    ); then
      rm -f "$PLAN_FILE"
      die "apply failed for $STACK; state may have changed, so a fresh plan is required."
    fi

    rm -f "$PLAN_FILE"
    ;;

  destroy-plan)
    rm -f "$DESTROY_PLAN_FILE"
    echo "[$STACK] init (${STATE_KEY})"
    init_remote
    echo "[$STACK] destroy plan (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform plan \
        -destroy \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        -var-file="$TFVARS" \
        -out="$DESTROY_PLAN_FILE"
    ); then
      rm -f "$DESTROY_PLAN_FILE"
      die "destroy plan failed for $STACK."
    fi
    ;;

  destroy)
    [ -f "$DESTROY_PLAN_FILE" ] \
      || die "saved destroy plan not found for $STACK; run destroy-plan first."

    confirm_direct_action destroy

    echo "[$STACK] destroy (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform apply \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        "$DESTROY_PLAN_FILE"
    ); then
      rm -f "$DESTROY_PLAN_FILE"
      die "destroy failed for $STACK; state may have changed, so a fresh destroy plan is required."
    fi

    remove_owned_ec2_key_pair
    rm -f "$DESTROY_PLAN_FILE"
    ;;
esac
