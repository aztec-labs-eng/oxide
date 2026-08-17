#!/usr/bin/env bash
#
# Plan, apply, or destroy one root in the split oxide-infra bootstrap.
#
# Usage:
#   deploy/util/terraform-stack.sh plan  <stack>
#   deploy/util/terraform-stack.sh apply <stack> [--yes]
#   deploy/util/terraform-stack.sh destroy-plan <stack>
#   deploy/util/terraform-stack.sh destroy      <stack> [--yes]
#
# Direct apply/destroy operations require a typed env confirmation
# unless --yes is supplied. bootstrap.sh supplies --yes only after confirming
# the complete wave.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../../infra" && pwd)"

ENV_NAME="${ENV_NAME:-dev}"
OXIDE_TREE="${OXIDE_TREE:-oxide}"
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

# The tree's shape and its roots come from the same file bootstrap.sh reads its wave order from, so a
# stack cannot be applicable in one and unknown in the other. The whitelist is the apply waves: a root
# that is deliberately never destroyed is still a root you can address directly.
TREE_DIR="$INFRA_DIR/$OXIDE_TREE"
BOOTSTRAP_DIR="$TREE_DIR/bootstrap"
WAVES_JSON="$BOOTSTRAP_DIR/waves.json"

command -v jq >/dev/null 2>&1 || die "jq not found on PATH."
[ -f "$WAVES_JSON" ] || die "OXIDE_TREE must name a directory under infra/ with a bootstrap/waves.json (got '${OXIDE_TREE}')."

jq -e --arg s "$STACK" '[.apply[].stacks[]] | index($s)' "$WAVES_JSON" >/dev/null \
  || die "unknown ${OXIDE_TREE} stack '${STACK}'; ${WAVES_JSON} declares $(jq -r '[.apply[].stacks[]] | join(", ")' "$WAVES_JSON")."

STATE_KEY_PREFIX="$(jq -r '.state_key_prefix' "$WAVES_JSON")"

# A root the tree applies and never destroys is refused here too, so the omission from the destroy
# waves is a rule rather than a habit bootstrap.sh happens to keep. Today that is 30-keys, in both
# trees that have one: a KMS key can only be SCHEDULED for deletion, and `derive_address` makes a
# replacement key a different Ethereum address — losing the ENS name it owns and the funds it holds.
if [ "$ACTION" = "destroy" ] || [ "$ACTION" = "destroy-plan" ]; then
  jq -e --arg s "$STACK" '[.destroy[].stacks[]] | index($s)' "$WAVES_JSON" >/dev/null \
    || die "refusing to destroy ${STACK}: ${WAVES_JSON} applies it and never destroys it. For 30-keys that is because signing keys outlive the env around them — destroying the root schedules every key for deletion (7-day minimum, never immediate) and a rebuild mints new addresses. Retire keys one at a time by removing them from keys/<env>.keys.yaml and applying."
fi

case "$TF_PARALLELISM" in
  ''|*[!0-9]*) die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')." ;;
  *) [ "$TF_PARALLELISM" -gt 0 ] \
       || die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')." ;;
esac

TFVARS="$BOOTSTRAP_DIR/envs/${ENV_NAME}.tfvars"
ENVS_JSON="$TREE_DIR/envs.json"
# A `flat` tree is one root with no stacks/ level to descend into.
if [ "$(jq -r '.layout' "$WAVES_JSON")" = "flat" ]; then
  STACK_DIR="$BOOTSTRAP_DIR"
else
  STACK_DIR="$BOOTSTRAP_DIR/stacks/$STACK"
fi
PLAN_FILE="$STACK_DIR/tfplan"
DESTROY_PLAN_FILE="$STACK_DIR/tfplan.destroy"

tfvar() {
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*$/\1/p" "$TFVARS" \
    | head -1
}

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
[ -f "$TFVARS" ] || die "tfvars not found: $TFVARS"
[ -f "$ENVS_JSON" ] || die "envs.json not found: $ENVS_JSON"
[ -d "$STACK_DIR" ] || die "stack root not found: $STACK_DIR"

# Account and region come from envs.json, the one file every root reads. The tfvars carry only the
# settings the bootstrap alone has.
ACCOUNT_ID="$(jq -re --arg e "$ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || die "no account_id for '${ENV_NAME}' in ${ENVS_JSON}."
REGION="$(jq -re --arg e "$ENV_NAME" '.[$e].region' "$ENVS_JSON")" \
  || die "no region for '${ENV_NAME}' in ${ENVS_JSON}."
EPHEMERAL="$(tfvar ephemeral)"

# The stack that owns a key-pair-bearing launch template, from the tree's waves.json; its key name is
# derived, not configured. Only the resolver declares one — its service host is the last launch
# template in the repo with a `key_name`, and the protocol's fleet hosts and the relayer are reached
# over Session Manager. A null ec2_key_stack matches no stack.
EC2_KEY_STACK="$(jq -r '.ec2_key_stack // ""' "$WAVES_JSON")"
EC2_KEY=""
[ -z "$EC2_KEY_STACK" ] || EC2_KEY="oxide-${OXIDE_TREE}-${ENV_NAME}"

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
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${ENVS_JSON} puts ${ENV_NAME} in ${ACCOUNT_ID}."

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
STATE_KEY="${STATE_KEY_PREFIX}/${ENV_NAME}/${STACK}.tfstate"

BACKEND_ARGS=(
  -backend-config="bucket=${STATE_BUCKET}"
  -backend-config="key=${STATE_KEY}"
  -backend-config="region=${REGION}"
  -backend-config="encrypt=true"
  -backend-config="use_lockfile=true"
)

init_remote() {
  aws s3api head-bucket --bucket "$STATE_BUCKET" >/dev/null 2>&1 \
    || die "state bucket ${STATE_BUCKET} does not exist or is not accessible; run deploy/bootstrap.sh first."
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
    read -r -p "Destroy ${STACK} in account ${ACTUAL_ACCOUNT}? Type 'destroy ${ENV_NAME}' to proceed: " reply
    [ "$reply" = "destroy ${ENV_NAME}" ] || die "aborted (got '${reply}')."
  else
    read -r -p "Apply ${STACK} to account ${ACTUAL_ACCOUNT}? Type '${ENV_NAME}' to proceed: " reply
    [ "$reply" = "$ENV_NAME" ] || die "aborted (got '${reply}')."
  fi
}

ensure_ec2_key_pair() {
  # One state creates the launch template that references the operator-managed EC2 key pair. Keep the
  # old bootstrap behavior at its apply boundary so planning remains read-only.
  if [ -z "$EC2_KEY_STACK" ] || [ "$STACK" != "$EC2_KEY_STACK" ]; then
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
    --tag-specifications "ResourceType=key-pair,Tags=[{Key=oxide:bootstrap-owned,Value=true},{Key=oxide:env,Value=${ENV_NAME}}]" \
    --query KeyMaterial \
    --output text > "$pem"
  chmod 600 "$pem"
  echo "[$STACK] key pair ${EC2_KEY}: created, private key at ${pem}"
}

remove_owned_ec2_key_pair() {
  if [ -z "$EC2_KEY_STACK" ] || [ "$STACK" != "$EC2_KEY_STACK" ]; then
    return 0
  fi

  local owned_count
  owned_count="$(aws ec2 describe-key-pairs \
    --key-names "$EC2_KEY" \
    --filters \
      "Name=tag:oxide:bootstrap-owned,Values=true" \
      "Name=tag:oxide:env,Values=${ENV_NAME}" \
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
        -var="env_name=$ENV_NAME" \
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
        -var="env_name=$ENV_NAME" \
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
