#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../../infra" && pwd)"

[ -n "${ENV_NAME:-}" ] || { echo "ERROR: ENV_NAME is not set — run this through deploy/bootstrap.sh, which exports it." >&2; exit 1; }
DEPLOYABLE="${DEPLOYABLE:-protocol}"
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

TREE_DIR="$INFRA_DIR/$DEPLOYABLE"
BOOTSTRAP_DIR="$TREE_DIR/bootstrap"
CONFIG_FILE="$TREE_DIR/deploy.yaml"

command -v jq >/dev/null 2>&1 || die "jq not found on PATH."
# Go yq v4 is required for strenv().
yq --version 2>/dev/null | grep -Eq 'mikefarah.*version v4\.' || die "yq (Go yq v4, mikefarah) not found on PATH."
[ -f "$CONFIG_FILE" ] || die "DEPLOYABLE must name a directory under infra/ with a deploy.yaml (got '${DEPLOYABLE}')."
BOOTSTRAP_JSON="$(yq -o=json -I=0 '.bootstrap' "$CONFIG_FILE")" \
  || die "invalid deploy config: $CONFIG_FILE"

printf '%s\n' "$BOOTSTRAP_JSON" | jq -e --arg s "$STACK" '[.apply[].stacks[]] | index($s)' >/dev/null \
  || die "unknown ${DEPLOYABLE} stack '${STACK}'; ${CONFIG_FILE} declares $(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '[.apply[].stacks[]] | join(", ")')."

STATE_KEY_PREFIX="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '.state_key_prefix')"

if [ "$ACTION" = "destroy" ] || [ "$ACTION" = "destroy-plan" ]; then
  printf '%s\n' "$BOOTSTRAP_JSON" | jq -e --arg s "$STACK" '[.destroy[].stacks[]] | index($s)' >/dev/null \
    || die "refusing to destroy ${STACK}: ${CONFIG_FILE} applies it and never destroys it. For 30-keys that is because signing keys outlive the env around them — destroying the root schedules every key for deletion (7-day minimum, never immediate) and a rebuild mints new addresses. Retire keys one at a time by removing them from keys/<env>.keys.yaml and applying."
fi

case "$TF_PARALLELISM" in
  ''|*[!0-9]*) die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')." ;;
  *) [ "$TF_PARALLELISM" -gt 0 ] \
       || die "TF_PARALLELISM must be a positive integer (got '${TF_PARALLELISM}')." ;;
esac

# stacks: roots under bootstrap/stacks/. flat: one root at bootstrap/, waves name logical stacks.
# roots: each stack is a flat sibling root directly under the tree (e.g. infra/world/pre).
case "$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '.layout')" in
  flat) STACK_DIR="$BOOTSTRAP_DIR" ;;
  roots) STACK_DIR="$TREE_DIR/$STACK" ;;
  *) STACK_DIR="$BOOTSTRAP_DIR/stacks/$STACK" ;;
esac
# Env + stack in the name: concurrent envs on one checkout (and flat layouts, where stacks share a
# dir) must not clobber each other's saved plans.
PLAN_FILE="$STACK_DIR/tfplan.${ENV_NAME}.${STACK}"
DESTROY_PLAN_FILE="$STACK_DIR/tfplan.destroy.${ENV_NAME}.${STACK}"

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
[ -d "$STACK_DIR" ] || die "stack root not found: $STACK_DIR"

ACCOUNT_ID="$(ENV_NAME="$ENV_NAME" yq -er '.environments[strenv(ENV_NAME)].aws.account_id' "$CONFIG_FILE")" \
  || die "no account_id for '${ENV_NAME}' in ${CONFIG_FILE}."
REGION="$(ENV_NAME="$ENV_NAME" yq -er '.environments[strenv(ENV_NAME)].aws.region' "$CONFIG_FILE")" \
  || die "no region for '${ENV_NAME}' in ${CONFIG_FILE}."
TFVARS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oxide-bootstrap-vars.XXXXXX")"
TFVARS="$TFVARS_DIR/bootstrap.tfvars.json"
trap 'rm -f "$TFVARS"; rmdir "$TFVARS_DIR"' EXIT
# -e makes missing mappings fail.
ENV_NAME="$ENV_NAME" yq -e -o=json '.environments[strenv(ENV_NAME)].bootstrap' "$CONFIG_FILE" > "$TFVARS" \
  || die "no bootstrap inputs for '${ENV_NAME}' in ${CONFIG_FILE}."
EPHEMERAL="$(jq -r '.ephemeral // false' "$TFVARS")"

EC2_KEY_STACK="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '.ec2_key_stack // ""')"
EC2_KEY=""
[ -z "$EC2_KEY_STACK" ] || EC2_KEY="oxide-${DEPLOYABLE}-${ENV_NAME}"

if { [ "$ACTION" = "destroy-plan" ] || [ "$ACTION" = "destroy" ]; } \
  && [ "$EPHEMERAL" != "true" ]; then
  die "automated destroy is limited to environments with ephemeral: true in deploy.yaml."
fi

export AWS_REGION="$REGION"

if [ "${OXIDE_VERIFIED_ACCOUNT:-}" = "$ACCOUNT_ID" ]; then
  ACTUAL_ACCOUNT="$OXIDE_VERIFIED_ACCOUNT"
else
  ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
    || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
fi
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${CONFIG_FILE} puts ${ENV_NAME} in ${ACCOUNT_ID}."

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
    || die "state bucket ${STATE_BUCKET} does not exist or is not accessible; run './oxide state provision --env ${ENV_NAME}'. Production may instead be provisioned by the platform owner."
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
