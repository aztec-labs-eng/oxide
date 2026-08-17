#!/usr/bin/env bash
#
# Runs one of the infra/ Terraform roots as a deploy step. The TS orchestrator owns which root, which
# inputs, and when; this script owns the mechanics — backend wiring, a saved plan, and handing the
# outputs back.
#
# The state bucket already exists (the account bootstrap made it), so there is no local-state dance
# here: init points straight at S3. The account id comes from the caller's own identity, which the
# orchestrator has already guarded against the env's shared handles.
#
# Emits `terraform output -json` as one line on stdout; every diagnostic goes to stderr, so a caller
# can capture the outputs with `out="$(deploy/util/terraform.sh)"`.
#
# Inputs (env):
#   TF_ROOT               `version` | `relayer` | `resolver` — selects the deployable's root
#   TF_ACTION             `apply` (default) | `plan` | `destroy`
#   TF_VARS_FILE          path to a generated .tfvars.json holding the per-deploy inputs. Passed as a
#                         file, never as -var: the services root takes an RPC URL carrying a
#                         provider API key, and argv is world-readable.
#   ENV_NAME   env name (default dev) — the key this env is looked up under in the
#                         deployable's own envs.json
#   VERSION               version slot id. Required for TF_ROOT=version and TF_ROOT=relayer.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=./lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

ENV_NAME="${ENV_NAME:-dev}"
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

# One directory per deployable under infra/, each holding its bootstrap, its deploy-time root and its
# own envs.json. The replicas are a data edit away from being three accounts.
case "$TF_ROOT" in
  version) TREE_DIR="${REPO_ROOT}/infra/oxide"; ROOT_DIR="${TREE_DIR}/version" ;;
  relayer) TREE_DIR="${REPO_ROOT}/infra/relayer"; ROOT_DIR="$TREE_DIR" ;;
  resolver) TREE_DIR="${REPO_ROOT}/infra/resolver"; ROOT_DIR="${TREE_DIR}/services" ;;
  *) oxide::die "terraform.sh: TF_ROOT must be 'version', 'relayer' or 'resolver' (got '${TF_ROOT}')." ;;
esac
[ -d "$ROOT_DIR" ] || oxide::die "terraform.sh: no such root: ${ROOT_DIR}"

ENVS_JSON="${TREE_DIR}/envs.json"
[ -f "$ENVS_JSON" ] || oxide::die "terraform.sh: ${ENVS_JSON} not found."

ACCOUNT_ID="$(jq -re --arg e "$ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || oxide::die "terraform.sh: no account_id for '${ENV_NAME}' in ${ENVS_JSON}."
REGION="$(jq -re --arg e "$ENV_NAME" '.[$e].region' "$ENVS_JSON")" \
  || oxide::die "terraform.sh: no region for '${ENV_NAME}' in ${ENVS_JSON}."
export AWS_DEFAULT_REGION="$REGION"

case "$TF_ROOT" in
  version)
    [ -n "${VERSION:-}" ] || oxide::die "terraform.sh: TF_ROOT=version requires VERSION."
    STATE_KEY="oxide-infra/${ENV_NAME}/versions/${VERSION}/terraform.tfstate"
    # Per (env, version) data dir, so two versions deploying from one checkout don't share a
    # .terraform/ — the same convention the bootstrap uses per env.
    export TF_DATA_DIR=".terraform.${ENV_NAME}-${VERSION}"
    ;;
  relayer)
    [ -n "${VERSION:-}" ] || oxide::die "terraform.sh: TF_ROOT=relayer requires VERSION."
    # The relayer's own state prefix, not the protocol's. Its lifetime is still the version's, which
    # is why the version is in the key; the owner is what the prefix names, and one prefix is what
    # lets the relayer deploy role be granted on its state without reaching the protocol's.
    STATE_KEY="oxide-relayer/${ENV_NAME}/versions/${VERSION}/terraform.tfstate"
    export TF_DATA_DIR=".terraform.${ENV_NAME}-${VERSION}-relayer"
    ;;
  resolver)
    # The resolver's own state prefix, for the same reason the relayer has one: its deploy role is
    # granted on `oxide-resolver/<env>/*` and nothing else in the shared bucket.
    STATE_KEY="oxide-resolver/${ENV_NAME}/services/terraform.tfstate"
    export TF_DATA_DIR=".terraform.${ENV_NAME}"
    ;;
esac

# The account comes from envs.json, not from the caller's identity: state must land in the bucket
# this env owns even if the ambient credentials point elsewhere. Wrong credentials fail on
# the bucket, and each root's own allowed_account_ids is the second guard.
STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"

cd "$ROOT_DIR"

oxide::log "== terraform ${TF_ACTION} (${ROOT_DIR#"${REPO_ROOT}/"}) =="
oxide::log "   state  : s3://${STATE_BUCKET}/${STATE_KEY}"
oxide::log "   vars   : $(basename "$TF_VARS_FILE")"

# -reconfigure so a data dir cached from another env or version is replaced rather than migrated onto
# this one — the failure mode that silently applies a plan to the wrong state.
terraform init -input=false -reconfigure \
  -backend-config="bucket=${STATE_BUCKET}" \
  -backend-config="key=${STATE_KEY}" \
  -backend-config="region=${AWS_DEFAULT_REGION}" >&2

VAR_FILES=(-var-file="$TF_VARS_FILE")

if [ "$TF_ACTION" = "destroy" ]; then
  terraform destroy -input=false -auto-approve "${VAR_FILES[@]}" >&2
  oxide::log "Destroyed ${ROOT_DIR#"${REPO_ROOT}/"} for ${ENV_NAME}${VERSION:+/${VERSION}}."
  exit 0
fi

# Plan to a file, then apply exactly that — the same shape as the bootstrap, so what is reviewed is
# what lands. -detailed-exitcode distinguishes "no changes" from "changes", which is the difference
# between a re-run that costs nothing and one that touches a live fleet.
PLAN_RC=0
terraform plan -input=false -detailed-exitcode -out=tfplan "${VAR_FILES[@]}" >&2 || PLAN_RC=$?
trap 'rm -f "${ROOT_DIR}/tfplan"' EXIT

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
  terraform apply -input=false tfplan >&2
fi

terraform output -json
