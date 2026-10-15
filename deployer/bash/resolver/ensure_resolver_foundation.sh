#!/usr/bin/env bash
# Creates or updates the resolver foundation without a bootstrap host, so the slow data stores and edge
# can be provisioned while the name units deploy. bootstrap_resolver_foundation runs afterwards.
set -euo pipefail

[[ $# -eq 3 ]] || {
  echo 'usage: ensure_resolver_foundation VAR_FILE BACKEND_FILE OUTPUT_JSON' >&2
  exit 2
}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
source "$root/deployer/bash/lib/resolver_common.sh"
resolver_load_namespace
var_file=$(realpath "$1")
backend_file=$(realpath "$2")
output_file=$3
project="$root/infra/resolver/foundation"
umask 077
tf_data_dir=$(mktemp -d)
plan=$(mktemp)
trap 'rm -rf -- "$tf_data_dir"; rm -f -- "$plan"' EXIT
export TF_DATA_DIR="$tf_data_dir"

terraform -chdir="$project" fmt -check
terraform -chdir="$project" init -reconfigure -input=false \
  -backend-config="$backend_file" -backend-config="key=$resolver_foundation_state_key"
terraform -chdir="$project" validate
mkdir -p "$(dirname "$output_file")"
# A bootstrap host left by an interrupted run belongs to bootstrap_resolver_foundation, which migrates the
# database again and retires it; applying bootstrap_enabled=false here would destroy it unverified.
if terraform -chdir="$project" output -json > "$output_file" 2>/dev/null &&
  jq -e '.bootstrap_instance_id.value != null' "$output_file" >/dev/null; then
  echo 'A bootstrap host is active; leaving the foundation to bootstrap_resolver_foundation'
  exit 0
fi
terraform -chdir="$project" plan -input=false -var-file="$var_file" \
  -var="environment=$TARGET_ENVIRONMENT" -var="operator_id=$OPERATOR_ID" \
  -var='bootstrap_enabled=false' -out="$plan"
if [[ -n ${NAMES_PLAN_DIR:-} && -n ${NAMES_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAMES_PLAN_DIR"
  cp "$plan" "$NAMES_PLAN_DIR/foundation-ensure.tfplan"
  node "$root/deployer/dist/cli.js" publish_names_plan "$plan" "$NAMES_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" operator "$OPERATOR_ID" foundation-ensure > "$NAMES_PLAN_DIR/foundation-ensure-plan-ref.json"
fi
terraform -chdir="$project" apply -input=false "$plan"
terraform -chdir="$project" output -json > "$output_file"
