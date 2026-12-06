#!/usr/bin/env bash
# shellcheck disable=SC2034
# Shared configuration and AWS/Terraform helpers for v5 snapshot stages.
set -euo pipefail

snapshot_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)

snapshot_load() {
  [[ $# -eq 2 ]] || { echo 'expected CONFIG_JSON OUT_DIR' >&2; return 2; }
  snapshot_config=$(realpath "$1")
  mkdir -p "$2"
  snapshot_out=$(cd "$2" && pwd -P)
  jq -e '
    (.environment | type == "string" and test("^[a-z][a-z0-9-]{0,14}[a-z0-9]$")) and
    (.aws_region | type == "string" and test("^[a-z]{2}-[a-z]+-[0-9]$")) and
    (.state_bucket | type == "string" and test("^[a-z0-9][a-z0-9.-]{2,62}$")) and
    (.rollup_version | type == "string" and test("^[1-9][0-9]{0,9}$")) and
    (.l1_chain_id | type == "number") and
    (.v5_commit | type == "string" and test("^[0-9a-f]{40}$")) and
    (.archive_key | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9/._-]*\\.tar(\\.zst|\\.gz)?$") and
      (contains("..") | not)) and
    (.archive_sha256 | type == "string" and test("^[0-9a-f]{64}$")) and
    (.pinned_block | type == "number" and . > 0 and . == floor) and
    (.dns_parameter_prefix | type == "string")
  ' "$snapshot_config" >/dev/null || { echo 'Invalid snapshot deployment config' >&2; return 2; }
  snapshot_environment=$(jq -er '.environment' "$snapshot_config")
  snapshot_region=$(jq -er '.aws_region' "$snapshot_config")
  snapshot_bucket=$(jq -er '.state_bucket' "$snapshot_config")
  snapshot_rollup=$(jq -er '.rollup_version' "$snapshot_config")
  snapshot_foundation_key="oxide/$snapshot_environment/snapshot/foundation/terraform.tfstate"
  snapshot_runtime_key="oxide/$snapshot_environment/snapshot/$snapshot_rollup/runtime/terraform.tfstate"
  [[ -z ${TARGET_ENVIRONMENT:-} || $TARGET_ENVIRONMENT == "$snapshot_environment" ]] || { echo 'Workflow environment differs from config' >&2; return 2; }
  [[ -z ${AWS_REGION:-} || $AWS_REGION == "$snapshot_region" ]] || { echo 'AWS region differs from config' >&2; return 2; }
}

snapshot_tf_init() {
  local kind=$1 key project backend
  [[ $kind == foundation || $kind == runtime ]] || return 2
  project="$snapshot_root/infra/snapshot/$kind"
  if [[ $kind == foundation ]]; then key=$snapshot_foundation_key; else key=$snapshot_runtime_key; fi
  backend="$snapshot_out/$kind-backend.hcl"
  printf 'bucket = "%s"\nregion = "%s"\nkey = "%s"\n' "$snapshot_bucket" "$snapshot_region" "$key" > "$backend"
  chmod 0600 "$backend"
  terraform -chdir="$project" fmt -check
  terraform -chdir="$project" init -reconfigure -input=false -backend-config="$backend"
  terraform -chdir="$project" validate
}

snapshot_tf_outputs() {
  terraform -chdir="$snapshot_root/infra/snapshot/$1" output -json
}

# snapshot_check_outputs KIND FILE: checks Terraform outputs against this deployment.
snapshot_check_outputs() {
  local kind=$1 file=$2
  [[ $(jq -er '.environment.value' "$file") == "$snapshot_environment" ]] || { echo "$kind environment mismatch" >&2; return 1; }
  if [[ $kind == runtime ]]; then
    [[ $(jq -er '.rollup_version.value' "$file") == "$snapshot_rollup" ]] || { echo 'Runtime rollup version mismatch' >&2; return 1; }
  else
    [[ $(jq -er '.aws_region.value' "$file") == "$snapshot_region" ]] || { echo 'Foundation region mismatch' >&2; return 1; }
  fi
}

snapshot_refresh_outputs() {
  local kind=$1 file="$snapshot_out/$1-outputs.json"
  snapshot_tf_init "$kind"
  snapshot_tf_outputs "$kind" > "$file"
  [[ $(jq 'length' "$file") -gt 0 ]] || { echo "No applied $kind state" >&2; return 1; }
  snapshot_check_outputs "$kind" "$file"
}

# snapshot_apply KIND TFVARS_JSON: plans and applies one root after checking any state it already holds.
snapshot_apply() {
  local kind=$1 vars=$2 project plan
  project="$snapshot_root/infra/snapshot/$kind"
  plan="$snapshot_out/$kind.tfplan"
  snapshot_tf_init "$kind"
  snapshot_tf_outputs "$kind" > "$snapshot_out/$kind-previous.json"
  if [[ $(jq 'length' "$snapshot_out/$kind-previous.json") -gt 0 ]]; then
    snapshot_check_outputs "$kind" "$snapshot_out/$kind-previous.json"
  fi
  terraform -chdir="$project" plan -input=false -lock-timeout=5m -var-file="$vars" -out="$plan"
  terraform -chdir="$project" apply -input=false -lock-timeout=5m "$plan"
  snapshot_tf_outputs "$kind" > "$snapshot_out/$kind-outputs.json"
  snapshot_check_outputs "$kind" "$snapshot_out/$kind-outputs.json"
}
