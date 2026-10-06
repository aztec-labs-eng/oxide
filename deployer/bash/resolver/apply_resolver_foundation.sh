#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo 'usage: apply_resolver_foundation VAR_FILE BACKEND_FILE OUTPUT_JSON' >&2
  exit 2
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
source "$root/deployer/bash/lib/resolver_common.sh"
resolver_load_namespace
var_file=$(realpath "$1")
backend_file=$(realpath "$2")
output_file=$3
project="$root/infra/resolver/foundation"

umask 077
plan=$(mktemp)
previous_outputs=$(mktemp)
tf_data_dir=$(mktemp -d)
export TF_DATA_DIR="$tf_data_dir"
trap 'rm -f -- "$plan" "$previous_outputs"; rm -rf -- "$tf_data_dir"' EXIT

terraform -chdir="$project" fmt -check
terraform -chdir="$project" init -reconfigure -input=false \
  -backend-config="$backend_file" -backend-config="key=$resolver_foundation_state_key"
terraform -chdir="$project" validate

# The one-time migration is a separate operation. Do not let the routine
# silently retire an active bootstrap host by forcing this variable to false.
terraform -chdir="$project" output -json > "$previous_outputs"
if ! jq -e --arg environment "$TARGET_ENVIRONMENT" --arg operator_id "$OPERATOR_ID" \
    '.environment.value == $environment and .operator_id.value == $operator_id and .bootstrap_instance_id.value == null and .secret_arns.value["db-app"]' \
    "$previous_outputs" >/dev/null; then
  echo 'Bootstrap the resolver database separately before this workflow.' >&2
  exit 1
fi
node "$root/deployer/dist/cli.js" check_resolver_bootstrap "$previous_outputs"
: "${NAMES_RELEASE_BUCKET:?NAMES_RELEASE_BUCKET is required}"
node "$root/deployer/dist/cli.js" verify_operator_bootstrap \
  "$NAMES_RELEASE_BUCKET" "$TARGET_ENVIRONMENT" "$OPERATOR_ID" "$previous_outputs"

terraform -chdir="$project" plan -input=false -var-file="$var_file" \
  -var="environment=$TARGET_ENVIRONMENT" -var="operator_id=$OPERATOR_ID" \
  -var='bootstrap_enabled=false' -out="$plan"
if [[ -n ${NAMES_PLAN_DIR:-} && -n ${NAMES_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAMES_PLAN_DIR"
  cp "$plan" "$NAMES_PLAN_DIR/foundation.tfplan"
  node "$root/deployer/dist/cli.js" publish_names_plan "$plan" "$NAMES_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" operator "$OPERATOR_ID" foundation > "$NAMES_PLAN_DIR/foundation-plan-ref.json"
fi
terraform -chdir="$project" apply -input=false "$plan"

mkdir -p "$(dirname "$output_file")"
terraform -chdir="$project" output -json > "$output_file"
