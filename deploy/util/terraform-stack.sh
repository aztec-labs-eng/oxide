#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../../infra" && pwd)"
RECONCILE_VALIDATOR="$SCRIPT_DIR/reconcile-destroy-plan.jq"
# shellcheck source=./environment.sh
source "$SCRIPT_DIR/environment.sh"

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
  plan|apply|destroy-plan|destroy|reconcile-destroy-plan|reconcile-destroy) ;;
  *) die "unsupported Terraform stack action '${ACTION}'." ;;
esac

TREE_DIR="$INFRA_DIR/$DEPLOYABLE"
BOOTSTRAP_DIR="$TREE_DIR/bootstrap"
CONFIG_FILE="$TREE_DIR/deploy.yaml"

command -v jq >/dev/null 2>&1 || die "jq not found on PATH."
[ -f "$CONFIG_FILE" ] || die "DEPLOYABLE must name a directory under infra/ with a deploy.yaml (got '${DEPLOYABLE}')."
BOOTSTRAP_JSON="$(oxide::yaml_file_json "$CONFIG_FILE" | jq -c '.bootstrap')" \
  || die "invalid deploy config: $CONFIG_FILE"

printf '%s\n' "$BOOTSTRAP_JSON" | jq -e --arg s "$STACK" '[.apply[].stacks[]] | index($s)' >/dev/null \
  || die "unknown ${DEPLOYABLE} stack '${STACK}'; ${CONFIG_FILE} declares $(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '[.apply[].stacks[]] | join(", ")')."

STATE_KEY_PREFIX="$(printf '%s\n' "$BOOTSTRAP_JSON" | jq -r '.state_key_prefix')"

if [[ "$ACTION" =~ ^(destroy|destroy-plan|reconcile-destroy|reconcile-destroy-plan)$ ]]; then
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
RECONCILE_PLAN_FILE="$STACK_DIR/tfplan.reconcile-destroy.${ENV_NAME}.${STACK}"

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
[ -d "$STACK_DIR" ] || die "stack root not found: $STACK_DIR"

ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || die "invalid environment '${ENV_NAME}' in infra/environments.yaml."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
TFVARS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oxide-bootstrap-vars.XXXXXX")"
TFVARS="$TFVARS_DIR/bootstrap.tfvars.json"
trap 'rm -rf "$TFVARS_DIR"' EXIT
oxide::terraform_environment_json "$ENV_NAME" "$DEPLOYABLE" > "$TFVARS" \
  || die "no resolved ${DEPLOYABLE} bootstrap inputs for '${ENV_NAME}' in infra/environments.yaml."
EPHEMERAL="$(jq -r '.ephemeral // false' "$TFVARS")"

if [[ "$ACTION" =~ ^(destroy|destroy-plan|reconcile-destroy|reconcile-destroy-plan)$ ]] \
  && [ "$EPHEMERAL" != "true" ]; then
  die "automated destroy is limited to environments with lifecycle.ephemeral: true in infra/environments.yaml."
fi

# One resolved input object serves a whole tree, but each root declares only the variables it uses. Terraform warns
# once per undeclared variable per root, and that warning block buries the progress and failure lines a long destroy
# needs to stay readable.
DECLARED="$({ grep -hoE '^variable[[:space:]]+"[^"]+"' "$STACK_DIR"/*.tf 2>/dev/null || true; } \
  | sed -E 's/.*"([^"]+)"$/\1/' | jq -R . | jq -sc .)"
if [ "$DECLARED" != "[]" ]; then
  jq --argjson declared "$DECLARED" 'with_entries(select(.key as $k | $declared | index($k)))' "$TFVARS" \
    > "${TFVARS}.scoped" \
    || die "could not scope ${DEPLOYABLE} inputs to the variables ${STACK} declares."
  mv "${TFVARS}.scoped" "$TFVARS"
fi

export AWS_REGION="$REGION"

if [ "${OXIDE_VERIFIED_ACCOUNT:-}" = "$ACCOUNT_ID" ]; then
  ACTUAL_ACCOUNT="$OXIDE_VERIFIED_ACCOUNT"
else
  ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
    || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
fi
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but infra/environments.yaml puts ${ENV_NAME} in ${ACCOUNT_ID}."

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
  elif [ "$verb" = "reconcile" ]; then
    read -r -p "Reconcile destroy protections for ${STACK}? Type 'reconcile ${ENV_NAME}' to proceed: " reply
    [ "$reply" = "reconcile ${ENV_NAME}" ] || die "aborted (got '${reply}')."
  else
    read -r -p "Apply ${STACK} to account ${ACTUAL_ACCOUNT}? Type '${ENV_NAME}' to proceed: " reply
    [ "$reply" = "$ENV_NAME" ] || die "aborted (got '${reply}')."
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

    rm -f "$DESTROY_PLAN_FILE"
    ;;

  reconcile-destroy-plan)
    rm -f "$RECONCILE_PLAN_FILE"
    echo "[$STACK] init (${STATE_KEY})"
    init_remote
    echo "[$STACK] destroy-protection reconciliation plan (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform plan \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        -var="env_name=$ENV_NAME" \
        -var-file="$TFVARS" \
        -out="$RECONCILE_PLAN_FILE"
    ); then
      rm -f "$RECONCILE_PLAN_FILE"
      die "destroy-protection reconciliation plan failed for $STACK."
    fi

    PLAN_JSON="$TFVARS_DIR/reconcile-plan.json"
    VIOLATIONS_FILE="$TFVARS_DIR/reconcile-violations.json"
    (
      cd "$STACK_DIR"
      terraform show -json "$RECONCILE_PLAN_FILE"
    ) > "$PLAN_JSON" || {
      rm -f "$RECONCILE_PLAN_FILE"
      die "could not inspect the reconciliation plan for $STACK."
    }
    jq -c -f "$RECONCILE_VALIDATOR" "$PLAN_JSON" > "$VIOLATIONS_FILE" || {
      rm -f "$RECONCILE_PLAN_FILE"
      die "could not validate the reconciliation plan for $STACK."
    }
    if [ "$(jq 'length' "$VIOLATIONS_FILE")" -ne 0 ]; then
      echo "[$STACK] unsafe reconciliation changes:" >&2
      jq -r '.[] | "  \(.address): actions=\(.actions | join(",")) changed=\(.changed | join(","))"' \
        "$VIOLATIONS_FILE" >&2
      rm -f "$RECONCILE_PLAN_FILE"
      die "refusing reconciliation for $STACK; only allow-listed destroy-safety updates may apply."
    fi
    SAFE_UPDATES="$(jq '[.resource_changes[]? | select(.change.actions == ["update"])] | length' "$PLAN_JSON")"
    echo "[$STACK] validated ${SAFE_UPDATES} destroy-safety update(s); no other mutation is present."
    ;;

  reconcile-destroy)
    [ -f "$RECONCILE_PLAN_FILE" ] \
      || die "saved reconciliation plan not found for $STACK; run reconcile-destroy-plan first."

    confirm_direct_action reconcile
    echo "[$STACK] reconcile destroy protections (parallelism ${TF_PARALLELISM})"
    if ! (
      cd "$STACK_DIR"
      terraform apply \
        -input=false \
        -parallelism="$TF_PARALLELISM" \
        "$RECONCILE_PLAN_FILE"
    ); then
      rm -f "$RECONCILE_PLAN_FILE"
      die "destroy-protection reconciliation failed for $STACK; create a fresh plan before retrying."
    fi

    rm -f "$RECONCILE_PLAN_FILE"
    ;;
esac
