#!/usr/bin/env bash
#
# Plan or apply one root in the split oxide-infra bootstrap.
#
# Usage:
#   scripts/terraform-stack.sh plan  <stack>
#   scripts/terraform-stack.sh apply <stack> [--yes]
#
# Direct applies require a typed deployment-env confirmation unless --yes is
# supplied. bootstrap.sh supplies --yes only after confirming the complete wave.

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
  plan|apply) ;;
  *) die "action must be 'plan' or 'apply' (got '${ACTION}')." ;;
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
MODE_FILE="$STACK_DIR/.tfplan-backend-mode"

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

[ -n "$ACCOUNT_ID" ] || die "could not read account_id from $TFVARS"
[ -n "$REGION" ] || die "could not read region from $TFVARS"
[ -n "$EC2_KEY" ] || die "could not read ec2_key_name from $TFVARS"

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
BACKEND_FILE="$STACK_DIR/backend.s3.tf"
LOCK_TABLE_NAME="${TF_LOCK_TABLE_NAME:-oxide-infra-tfstate-locks}"
STATE_KMS_KEY_ID="${TF_STATE_KMS_KEY_ID:-alias/oxide-infra-tfstate}"
BACKEND_TEMPLATE="$STACK_DIR/backend.s3.tf.disabled"

if [ "$STACK" = "00-backend" ]; then
  [ -f "$BACKEND_TEMPLATE" ] \
    || die "backend template not found for $STACK: $BACKEND_TEMPLATE"
fi

BACKEND_ARGS=(
  -backend-config="bucket=${STATE_BUCKET}"
  -backend-config="key=${STATE_KEY}"
  -backend-config="region=${REGION}"
  -backend-config="dynamodb_table=${LOCK_TABLE_NAME}"
  -backend-config="encrypt=true"
  -backend-config="kms_key_id=${STATE_KMS_KEY_ID}"
)

remote_state_exists() {
  aws s3api head-object --bucket "$STATE_BUCKET" --key "$STATE_KEY" >/dev/null 2>&1
}

init_remote() {
  # Only 00-backend has to hide its backend block for the first local apply.
  # Every downstream root declares an empty S3 backend in its committed main.tf.
  if [ "$STACK" = "00-backend" ]; then
    cp "$BACKEND_TEMPLATE" "$BACKEND_FILE"
  fi
  (
    cd "$STACK_DIR"
    terraform init -input=false -reconfigure "${BACKEND_ARGS[@]}" >/dev/null
  )
}

init_backend_for_plan() {
  if [ "$STACK" = "00-backend" ] && ! remote_state_exists; then
    rm -f "$BACKEND_FILE"
    (
      cd "$STACK_DIR"
      terraform init -input=false -reconfigure >/dev/null
    )
    echo local > "$MODE_FILE"
  else
    init_remote
    echo remote > "$MODE_FILE"
  fi
}

confirm_direct_apply() {
  if [ "$AUTO_YES" = true ]; then
    return
  fi

  local reply
  read -r -p "Apply ${STACK} to account ${ACTUAL_ACCOUNT}? Type '${DEPLOYMENT_ENV_NAME}' to proceed: " reply
  [ "$reply" = "$DEPLOYMENT_ENV_NAME" ] || die "aborted (got '${reply}')."
}

ensure_ec2_key_pair() {
  # Only the platform state creates launch templates that directly reference the
  # operator-managed EC2 key pair. Keep the old bootstrap behavior at its apply
  # boundary so planning remains read-only.
  [ "$STACK" = "20-platform" ] || return

  if aws ec2 describe-key-pairs --key-names "$EC2_KEY" >/dev/null 2>&1; then
    echo "[$STACK] key pair ${EC2_KEY}: exists"
    return
  fi

  local pem="$HOME/.ssh/${EC2_KEY}.pem"
  [ ! -e "$pem" ] \
    || die "key pair ${EC2_KEY} is missing in AWS but ${pem} already exists locally; resolve by hand to avoid clobbering it."

  mkdir -p "$HOME/.ssh"
  aws ec2 create-key-pair --key-name "$EC2_KEY" --query KeyMaterial --output text > "$pem"
  chmod 600 "$pem"
  echo "[$STACK] key pair ${EC2_KEY}: created, private key at ${pem}"
}

migrate_backend_state() {
  local backup
  backup="$HOME/oxide-infra-bootstrap-${DEPLOYMENT_ENV_NAME}-${STACK}-$(date -u +%Y%m%dT%H%M%SZ).tfstate.bak"

  [ -f "$STACK_DIR/terraform.tfstate" ] \
    || die "local backend apply completed but no terraform.tfstate exists for migration."
  cp "$STACK_DIR/terraform.tfstate" "$backup"
  echo "[$STACK] local state backed up to ${backup}"

  cp "$BACKEND_TEMPLATE" "$BACKEND_FILE"
  (
    cd "$STACK_DIR"
    terraform init -migrate-state -force-copy -input=false "${BACKEND_ARGS[@]}"

    echo "[$STACK] verify migrated state (expect no changes)"
    local rc=0
    terraform plan \
      -input=false \
      -parallelism="$TF_PARALLELISM" \
      -detailed-exitcode \
      -var-file="$TFVARS" >/dev/null || rc=$?
    case "$rc" in
      0) echo "[$STACK] migrated state is clean." ;;
      2) die "post-migration plan shows drift; backup is ${backup}." ;;
      *) die "post-migration verification errored with exit ${rc}; backup is ${backup}." ;;
    esac
  )
}

case "$ACTION" in
  plan)
    # A failed re-plan must never leave an older saved plan eligible for apply.
    rm -f "$PLAN_FILE" "$MODE_FILE"
    echo "[$STACK] init (${STATE_KEY})"
    init_backend_for_plan
    echo "[$STACK] plan (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform plan \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        -var-file="$TFVARS" \
        -out="$PLAN_FILE"
    ); then
      rm -f "$PLAN_FILE" "$MODE_FILE"
      die "plan failed for $STACK."
    fi
    ;;

  apply)
    [ -f "$PLAN_FILE" ] || die "saved plan not found for $STACK; run plan first."
    [ -f "$MODE_FILE" ] || die "backend mode not found for $STACK; run plan first."

    confirm_direct_apply
    ensure_ec2_key_pair

    BACKEND_MODE="$(sed -n '1p' "$MODE_FILE")"
    case "$BACKEND_MODE" in
      local|remote) ;;
      *) die "invalid saved backend mode '${BACKEND_MODE}' for $STACK; re-plan." ;;
    esac

    echo "[$STACK] apply (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform apply \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        "$PLAN_FILE"
    ); then
      rm -f "$PLAN_FILE" "$MODE_FILE"
      die "apply failed for $STACK; state may have changed, so a fresh plan is required."
    fi

    if [ "$STACK" = "00-backend" ] && [ "$BACKEND_MODE" = local ]; then
      echo "[$STACK] migrate local state to s3://${STATE_BUCKET}/${STATE_KEY}"
      if ! migrate_backend_state; then
        rm -f "$PLAN_FILE" "$MODE_FILE"
        die "backend migration or verification failed for $STACK; inspect the local backup before retrying."
      fi
    fi

    rm -f "$PLAN_FILE" "$MODE_FILE"
    ;;
esac
