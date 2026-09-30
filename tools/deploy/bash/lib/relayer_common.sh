#!/usr/bin/env bash
# shellcheck disable=SC2034
# Shared, public configuration and AWS/Terraform helpers for relayer stages.
set -euo pipefail

relayer_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)

relayer_load() {
  [[ $# -eq 2 ]] || { echo 'expected CONFIG_JSON OUT_DIR' >&2; return 2; }
  relayer_config=$(realpath "$1")
  mkdir -p "$2"
  relayer_out=$(cd "$2" && pwd -P)
  jq -e '
    (.environment | type == "string" and test("^[a-z][a-z0-9-]{1,15}$")) and
    (.relayer_id | type == "string" and test("^[a-z][a-z0-9-]{1,19}$")) and
    (.aws_region | type == "string" and test("^[a-z]{2}-[a-z]+-[0-9]$")) and
    (.state_bucket | type == "string" and test("^[a-z0-9][a-z0-9.-]{2,62}$")) and
    (.catalog_bucket | type == "string" and test("^[a-z0-9][a-z0-9.-]{2,62}$")) and
    (.portal_address | type == "string" and test("^0x[0-9a-fA-F]{40}$")) and
    (.receipts | type == "object" and ([.core, .operations, .fleet] | all(. as $ref |
      ($ref | type == "object") and ($ref.sha256 | type == "string" and test("^[0-9a-f]{64}$")) and
      ($ref.path | type == "string" and endswith("/" + $ref.sha256 + ".json"))))) and
    (.vpc_cidr | type == "string") and
    (.availability_zones | type == "array" and length == 2) and
    (.ami_id | type == "string" and test("^ami-[0-9a-f]+$")) and
    ((.deployment_env_manifest_url // "https://unset/") | type == "string" and test("^https://[^/@?#]+($|/)") and (contains("@") | not))
  ' "$relayer_config" >/dev/null || { echo 'Invalid relayer deployment config' >&2; return 2; }
  relayer_environment=$(jq -er '.environment' "$relayer_config")
  relayer_id=$(jq -er '.relayer_id' "$relayer_config")
  relayer_region=$(jq -er '.aws_region' "$relayer_config")
  relayer_bucket=$(jq -er '.state_bucket' "$relayer_config")
  relayer_portal=$(jq -er '.portal_address | ascii_downcase' "$relayer_config")
  relayer_foundation_key="relayer/$relayer_environment/$relayer_id/foundation/terraform.tfstate"
  relayer_runtime_key="relayer/$relayer_environment/$relayer_id/runtime/terraform.tfstate"
  [[ -z ${TARGET_ENVIRONMENT:-} || $TARGET_ENVIRONMENT == "$relayer_environment" ]] || { echo 'Workflow environment differs from config' >&2; return 2; }
  [[ -z ${RELAYER_ID:-} || $RELAYER_ID == "$relayer_id" ]] || { echo 'Workflow relayer ID differs from config' >&2; return 2; }
  [[ -z ${AWS_REGION:-} || $AWS_REGION == "$relayer_region" ]] || { echo 'AWS region differs from config' >&2; return 2; }
}

relayer_tf_init() {
  local kind=$1 key project backend
  [[ $kind == foundation || $kind == runtime ]] || return 2
  project="$relayer_root/infra/relayer/$kind"
  if [[ $kind == foundation ]]; then key=$relayer_foundation_key; else key=$relayer_runtime_key; fi
  backend="$relayer_out/$kind-backend.hcl"
  printf 'bucket = "%s"\nregion = "%s"\nkey = "%s"\n' "$relayer_bucket" "$relayer_region" "$key" > "$backend"
  chmod 0600 "$backend"
  terraform -chdir="$project" fmt -check
  terraform -chdir="$project" init -reconfigure -input=false -backend-config="$backend"
  terraform -chdir="$project" validate
}

relayer_tf_outputs() {
  terraform -chdir="$relayer_root/infra/relayer/$1" output -json
}

relayer_guard_plan() {
  local kind=$1 plan=$2
  terraform -chdir="$relayer_root/infra/relayer/$kind" show -json "$plan" \
    | jq -e '[.resource_changes[]? | select(.change.actions | index("delete"))] | length == 0' >/dev/null \
    || { echo "The $kind plan removes or replaces a resource; review and migrate it separately" >&2; return 1; }
}

relayer_check_outputs() {
  local kind=$1 file=$2
  [[ $(jq -er '.environment.value' "$file") == "$relayer_environment" ]] || { echo "$kind environment mismatch" >&2; return 1; }
  [[ $(jq -er '.relayer_id.value' "$file") == "$relayer_id" ]] || { echo "$kind relayer ID mismatch" >&2; return 1; }
  if [[ $kind == runtime ]]; then
    [[ $(jq -er '.portal_address.value | ascii_downcase' "$file") == "$relayer_portal" ]] || { echo 'Relayer ID is bound to a different Portal' >&2; return 1; }
  else
    [[ $(jq -er '.aws_region.value' "$file") == "$relayer_region" ]] || { echo 'Foundation region mismatch' >&2; return 1; }
  fi
}

relayer_refresh_outputs() {
  local kind=$1 file="$relayer_out/$1-outputs.json"
  relayer_tf_init "$kind"
  relayer_tf_outputs "$kind" > "$file"
  [[ $(jq 'length' "$file") -gt 0 ]] || { echo "No applied $kind state" >&2; return 1; }
  relayer_check_outputs "$kind" "$file"
}
