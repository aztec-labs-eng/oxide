#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 6 ]]; then
  echo 'usage: apply_resolver_runtime VAR_FILE BACKEND_FILE CONTRACTS_JSON IMAGE_JSON CHANNEL_JSON OUTPUT_JSON' >&2
  exit 2
fi

: "${RESOLVER_STATE_BUCKET:?RESOLVER_STATE_BUCKET is required}"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
source "$root/tools/deploy/bash/lib/resolver_common.sh"
resolver_load_namespace
var_file=$(realpath "$1")
backend_file=$(realpath "$2")
contracts_file=$(realpath "$3")
image_file=$(realpath "$4")
channel_file=$(realpath "$5")
output_file=$6
project="$root/infra/resolver/runtime"

registry=$(jq -er '.nameRegistryAddress' "$contracts_file")
resolver=$(jq -er '.resolverAddress' "$contracts_file")
factory=$(jq -er '.sipaFactoryAddress' "$contracts_file")
deposit_subsidy=$(jq -r '.depositSubsidyAddress // empty' "$contracts_file")
deposit_subsidy_args=()
if [[ -n $deposit_subsidy ]]; then
  deposit_subsidy_args=(-var="deposit_subsidy_address=$deposit_subsidy")
fi
digest=$(jq -er '.digest' "$image_file")
executor=$(jq -er '.executor.address | select(test("^0x[0-9A-Fa-f]{40}$"))' "$channel_file")
broadcaster=$(jq -er '.broadcaster.address | select(test("^0x[0-9A-Fa-f]{64}$"))' "$channel_file")

umask 077
plan=$(mktemp)
tf_data_dir=$(mktemp -d)
export TF_DATA_DIR="$tf_data_dir"
trap 'rm -f -- "$plan"; rm -rf -- "$tf_data_dir"' EXIT

terraform -chdir="$project" fmt -check
terraform -chdir="$project" init -reconfigure -input=false \
  -backend-config="$backend_file" -backend-config="key=$resolver_runtime_state_key"
terraform -chdir="$project" validate
terraform -chdir="$project" plan -input=false -var-file="$var_file" \
  -var="environment=$TARGET_ENVIRONMENT" -var="namestack_id=$NAMESTACK_ID" \
  -var="foundation_state_bucket=$RESOLVER_STATE_BUCKET" \
  -var="name_registry_address=$registry" \
  -var="resolver_address=$resolver" \
  -var="sipa_factory_address=$factory" \
  "${deposit_subsidy_args[@]}" \
  -var="operation_executor_address=$executor" \
  -var="broadcaster_address=$broadcaster" \
  -var="image_digest=$digest" \
  -out="$plan"
if [[ -n ${NAME_STACK_PLAN_DIR:-} && -n ${NAME_STACK_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAME_STACK_PLAN_DIR"
  cp "$plan" "$NAME_STACK_PLAN_DIR/runtime.tfplan"
  node "$root/tools/deploy/dist/cli.js" publish_name_stack_plan "$plan" "$NAME_STACK_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" runtime > "$NAME_STACK_PLAN_DIR/runtime-plan-ref.json"
fi
terraform -chdir="$project" apply -input=false "$plan"

mkdir -p "$(dirname "$output_file")"
terraform -chdir="$project" output -json > "$output_file"
