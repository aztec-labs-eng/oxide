#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'usage: read_resolver_foundation BACKEND_FILE OUTPUT_JSON' >&2
  exit 2
fi

: "${NAMES_RELEASE_BUCKET:?NAMES_RELEASE_BUCKET is required}"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
source "$root/deployer/bash/lib/resolver_common.sh"
resolver_load_namespace
backend_file=$(realpath "$1")
output_file=$2
project="$root/infra/resolver/foundation"

umask 077
tf_data_dir=$(mktemp -d)
export TF_DATA_DIR="$tf_data_dir"
trap 'rm -rf -- "$tf_data_dir"' EXIT

# A runtime update reads the bootstrapped foundation and never plans or applies it.
terraform -chdir="$project" init -reconfigure -input=false \
  -backend-config="$backend_file" -backend-config="key=$resolver_foundation_state_key"
mkdir -p "$(dirname "$output_file")"
terraform -chdir="$project" output -json > "$output_file"
jq -e --arg environment "$TARGET_ENVIRONMENT" --arg operator_id "$OPERATOR_ID" \
    '.environment.value == $environment and .operator_id.value == $operator_id and .bootstrap_instance_id.value == null and .secret_arns.value["db-app"]' \
    "$output_file" >/dev/null || {
  echo 'Deploy the resolver operator before updating its runtime.' >&2
  exit 1
}
node "$root/deployer/dist/cli.js" check_resolver_bootstrap "$output_file"
node "$root/deployer/dist/cli.js" verify_operator_bootstrap \
  "$NAMES_RELEASE_BUCKET" "$TARGET_ENVIRONMENT" "$OPERATOR_ID" "$output_file" \
  > "$(dirname "$output_file")/bootstrap-ref.json"
