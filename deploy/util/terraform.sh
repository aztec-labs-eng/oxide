#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=./lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"
# shellcheck source=./environment.sh
source "${REPO_ROOT}/deploy/util/environment.sh"

[ -n "${ENV_NAME:-}" ] || oxide::die "terraform.sh: ENV_NAME is not set — the deploy orchestrator exports it."
TF_ACTION="${TF_ACTION:-apply}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

for var in TF_ROOT TF_VARS_FILE; do
  [ -n "${!var:-}" ] || oxide::die "terraform.sh: missing required env ${var}."
done
[ -f "$TF_VARS_FILE" ] || oxide::die "terraform.sh: TF_VARS_FILE not found: ${TF_VARS_FILE}"
for t in jq terraform; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

case "$TF_ROOT" in
  protocol) TREE_DIR="${REPO_ROOT}/infra/protocol"; ROOT_DIR="${TREE_DIR}/version" ;;
  relayer) TREE_DIR="${REPO_ROOT}/infra/relayer"; ROOT_DIR="$TREE_DIR" ;;
  resolver) TREE_DIR="${REPO_ROOT}/infra/resolver"; ROOT_DIR="${TREE_DIR}/services" ;;
  *) oxide::die "terraform.sh: TF_ROOT must be 'protocol', 'relayer' or 'resolver' (got '${TF_ROOT}')." ;;
esac
[ -d "$ROOT_DIR" ] || oxide::die "terraform.sh: no such root: ${ROOT_DIR}"

ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || oxide::die "terraform.sh: invalid environment '${ENV_NAME}'."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
export AWS_DEFAULT_REGION="$REGION"

case "$TF_ROOT" in
  protocol)
    [ -n "${VERSION:-}" ] || oxide::die "terraform.sh: TF_ROOT=protocol requires VERSION."
    STATE_KEY="oxide-infra/${ENV_NAME}/versions/${VERSION}/terraform.tfstate"
    export TF_DATA_DIR=".terraform.${ENV_NAME}-${VERSION}"
    ;;
  relayer)
    [ -n "${VERSION:-}" ] || oxide::die "terraform.sh: TF_ROOT=relayer requires VERSION."
    STATE_KEY="oxide-relayer/${ENV_NAME}/versions/${VERSION}/terraform.tfstate"
    export TF_DATA_DIR=".terraform.${ENV_NAME}-${VERSION}-relayer"
    ;;
  resolver)
    STATE_KEY="oxide-resolver/${ENV_NAME}/services/terraform.tfstate"
    export TF_DATA_DIR=".terraform.${ENV_NAME}"
    ;;
esac

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"

command -v aws >/dev/null 2>&1 || oxide::die "aws CLI not found on PATH."
aws s3api head-bucket --bucket "$STATE_BUCKET" --region "$AWS_DEFAULT_REGION" >/dev/null 2>&1 \
  || oxide::die "state bucket ${STATE_BUCKET} does not exist or is not accessible; run './oxide state provision --env ${ENV_NAME}'. Production may instead be provisioned by the platform owner."

cd "$ROOT_DIR"

oxide::log "== terraform ${TF_ACTION} (${ROOT_DIR#"${REPO_ROOT}/"}) =="
oxide::log "   state  : s3://${STATE_BUCKET}/${STATE_KEY}"
oxide::log "   vars   : $(basename "$TF_VARS_FILE")"

terraform init -input=false -reconfigure \
  -backend-config="bucket=${STATE_BUCKET}" \
  -backend-config="key=${STATE_KEY}" \
  -backend-config="region=${AWS_DEFAULT_REGION}" >&2

VAR_FILES=(-var-file="$TF_VARS_FILE")
TARGET_ARGS=()
if [ -n "${TF_TARGETS:-}" ]; then
  IFS=',' read -r -a REQUESTED_TARGETS <<<"$TF_TARGETS"
  TARGET_PATTERN='^[a-zA-Z0-9_.\[\]-]+$'
  for target in "${REQUESTED_TARGETS[@]}"; do
    [[ "$target" =~ $TARGET_PATTERN ]] \
      || oxide::die "terraform.sh: invalid target '${target}'."
    TARGET_ARGS+=("-target=${target}")
  done
  oxide::log "   target : ${REQUESTED_TARGETS[*]}"
fi

if [ "$TF_ACTION" = "destroy" ]; then
  terraform destroy -input=false -auto-approve "${VAR_FILES[@]}" >&2
  oxide::log "Destroyed ${ROOT_DIR#"${REPO_ROOT}/"} for ${ENV_NAME}${VERSION:+/${VERSION}}."
  exit 0
fi

# Env (+ version) in the name: concurrent envs share this root dir and must not clobber each
# other's saved plans. The data dirs are already scoped the same way.
PLAN_FILE="tfplan.${ENV_NAME}${VERSION:+-${VERSION}}"

PLAN_RC=0
terraform plan -input=false -detailed-exitcode -out="$PLAN_FILE" "${VAR_FILES[@]}" "${TARGET_ARGS[@]}" >&2 || PLAN_RC=$?
trap 'rm -f "${ROOT_DIR}/${PLAN_FILE}"' EXIT

case "$PLAN_RC" in
  0) oxide::log "   plan   : no changes." ;;
  2) oxide::log "   plan   : changes pending." ;;
  *) oxide::die "terraform plan failed (exit ${PLAN_RC})." ;;
esac

if [ "$TF_ACTION" = "plan" ]; then
  terraform output -json
  exit 0
fi

if [ "$PLAN_RC" = 2 ]; then
  terraform apply -input=false "$PLAN_FILE" >&2
fi

terraform output -json
