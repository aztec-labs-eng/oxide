#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo 'usage: apply_resolver_foundation VAR_FILE BACKEND_FILE OUTPUT_JSON' >&2
  exit 2
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
source "$root/tools/deploy/bash/lib/resolver_common.sh"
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
if ! jq -e --arg environment "$TARGET_ENVIRONMENT" --arg namestack_id "$NAMESTACK_ID" \
    '.environment.value == $environment and .namestack_id.value == $namestack_id and .bootstrap_instance_id.value == null and .secret_arns.value["db-app"]' \
    "$previous_outputs" >/dev/null; then
  echo 'Bootstrap the resolver database separately before this workflow.' >&2
  exit 1
fi
node "$root/tools/deploy/dist/cli.js" check_resolver_bootstrap "$previous_outputs"
: "${NAME_STACK_RELEASE_BUCKET:?NAME_STACK_RELEASE_BUCKET is required}"
node "$root/tools/deploy/dist/cli.js" verify_name_stack_bootstrap \
  "$NAME_STACK_RELEASE_BUCKET" "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" "$previous_outputs"

terraform -chdir="$project" plan -input=false -var-file="$var_file" \
  -var="environment=$TARGET_ENVIRONMENT" -var="namestack_id=$NAMESTACK_ID" \
  -var='bootstrap_enabled=false' -out="$plan"
if [[ -n ${NAME_STACK_PLAN_DIR:-} && -n ${NAME_STACK_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAME_STACK_PLAN_DIR"
  cp "$plan" "$NAME_STACK_PLAN_DIR/foundation.tfplan"
  node "$root/tools/deploy/dist/cli.js" publish_name_stack_plan "$plan" "$NAME_STACK_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" foundation > "$NAME_STACK_PLAN_DIR/foundation-plan-ref.json"
fi
terraform -chdir="$project" apply -input=false "$plan"

mkdir -p "$(dirname "$output_file")"
terraform -chdir="$project" output -json > "$output_file"
