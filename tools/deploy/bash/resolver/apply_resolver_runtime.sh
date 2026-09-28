#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 5 ]]; then
  echo 'usage: apply_resolver_runtime VAR_FILE BACKEND_FILE CONTRACTS_JSON IMAGE_JSON OUTPUT_JSON' >&2
  exit 2
fi

: "${RESOLVER_STATE_BUCKET:?RESOLVER_STATE_BUCKET is required}"
: "${RESOLVER_OPERATION_EXECUTOR_ADDRESS:?RESOLVER_OPERATION_EXECUTOR_ADDRESS is required}"
: "${RESOLVER_BROADCASTER_ADDRESS:?RESOLVER_BROADCASTER_ADDRESS is required}"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
source "$root/tools/deploy/bash/lib/resolver_common.sh"
resolver_load_namespace
var_file=$(realpath "$1")
backend_file=$(realpath "$2")
contracts_file=$(realpath "$3")
image_file=$(realpath "$4")
output_file=$5
project="$root/infra/resolver/runtime"

registry=$(jq -er '.nameRegistryAddress' "$contracts_file")
resolver=$(jq -er '.resolverAddress' "$contracts_file")
factory=$(jq -er '.sipaFactoryAddress' "$contracts_file")
digest=$(jq -er '.digest' "$image_file")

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
  -var="operation_executor_address=$RESOLVER_OPERATION_EXECUTOR_ADDRESS" \
  -var="broadcaster_address=$RESOLVER_BROADCASTER_ADDRESS" \
  -var="image_digest=$digest" \
  -out="$plan"
terraform -chdir="$project" apply -input=false "$plan"

mkdir -p "$(dirname "$output_file")"
terraform -chdir="$project" output -json > "$output_file"
