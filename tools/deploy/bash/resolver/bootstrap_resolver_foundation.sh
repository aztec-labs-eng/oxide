#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 4 ]] || {
  echo 'usage: bootstrap_resolver_foundation VAR_FILE BACKEND_FILE OUTPUT_JSON RUNTIME_VARS_JSON' >&2
  exit 2
}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
source "$root/tools/deploy/bash/lib/resolver_common.sh"
resolver_load_namespace
var_file=$(realpath "$1")
backend_file=$(realpath "$2")
output_file=$3
runtime_vars=$(realpath "$4")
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
if terraform -chdir="$project" output -json > "$output_file" 2>/dev/null && \
  jq -e --arg environment "$TARGET_ENVIRONMENT" --arg id "$NAMESTACK_ID" \
    '.environment.value == $environment and .namestack_id.value == $id and
      .bootstrap_instance_id.value == null and .secret_arns.value["db-app"]' \
    "$output_file" >/dev/null; then
  if node "$root/tools/deploy/dist/cli.js" check_resolver_bootstrap "$output_file" && \
    node "$root/tools/deploy/dist/cli.js" verify_name_stack_bootstrap \
      "$NAME_STACK_RELEASE_BUCKET" "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" "$output_file" \
      > "$(dirname "$output_file")/bootstrap-ref.json"; then
    echo 'Resolver foundation is already bootstrapped'
    exit 0
  fi
fi
terraform -chdir="$project" plan -input=false -var-file="$var_file" \
  -var="environment=$TARGET_ENVIRONMENT" -var="namestack_id=$NAMESTACK_ID" \
  -var='bootstrap_enabled=true' -out="$plan"
if [[ -n ${NAME_STACK_PLAN_DIR:-} && -n ${NAME_STACK_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAME_STACK_PLAN_DIR"
  cp "$plan" "$NAME_STACK_PLAN_DIR/foundation-bootstrap.tfplan"
  node "$root/tools/deploy/dist/cli.js" publish_name_stack_plan "$plan" "$NAME_STACK_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" foundation-bootstrap > "$NAME_STACK_PLAN_DIR/foundation-bootstrap-plan-ref.json"
fi
terraform -chdir="$project" apply -input=false "$plan"
mkdir -p "$(dirname "$output_file")"
terraform -chdir="$project" output -json > "$output_file"
bash "$root/tools/deploy/bash/shared/seed_env_secrets.sh" \
  "$root/infra/resolver/env.json" "$output_file" --require RESOLVER_DB_APP
bootstrap_instance=$(jq -er '.bootstrap_instance_id.value' "$output_file")
migration_command=$(bash "$root/tools/deploy/bash/resolver/bootstrap_resolver_db.sh" "$output_file" "$runtime_vars")

terraform -chdir="$project" plan -input=false -var-file="$var_file" \
  -var="environment=$TARGET_ENVIRONMENT" -var="namestack_id=$NAMESTACK_ID" \
  -var='bootstrap_enabled=false' -out="$plan"
if [[ -n ${NAME_STACK_PLAN_DIR:-} && -n ${NAME_STACK_RELEASE_BUCKET:-} ]]; then
  cp "$plan" "$NAME_STACK_PLAN_DIR/foundation-retire.tfplan"
  node "$root/tools/deploy/dist/cli.js" publish_name_stack_plan "$plan" "$NAME_STACK_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" foundation-retire > "$NAME_STACK_PLAN_DIR/foundation-retire-plan-ref.json"
fi
terraform -chdir="$project" apply -input=false "$plan"
terraform -chdir="$project" output -json > "$output_file"
node "$root/tools/deploy/dist/cli.js" check_resolver_bootstrap "$output_file"
node "$root/tools/deploy/dist/cli.js" publish_name_stack_bootstrap "$output_file" \
  "$NAME_STACK_RELEASE_BUCKET" "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" \
  "$bootstrap_instance" "$migration_command" > "$(dirname "$output_file")/bootstrap-ref.json"
