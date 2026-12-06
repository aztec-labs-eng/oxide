#!/usr/bin/env bash
# Decide whether the first fleet provision still needs the count-zero services apply.
set -euo pipefail

[[ $# -eq 2 ]] || {
  echo 'usage: check_tee_services_bootstrap.sh FLEET_ID OUT_DIR' >&2
  exit 2
}
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${TEE_STATE_BUCKET:?TEE_STATE_BUCKET is required}"

root=$(cd "$(dirname "$0")/../../.." && pwd -P)
fleet_id=$1
output_dir=$2
bash "$root/deployer/bash/tee/prepare_tee_tfvars.sh" services "$fleet_id" "$output_dir"
first=$(jq -r '.first' "$output_dir/changes.json")
[[ $first == true || $first == false ]] || {
  echo 'Fleet selection is missing first-rollout status' >&2
  exit 1
}

state_key="tee/$TARGET_ENVIRONMENT/$fleet_id/services/terraform.tfstate"
state_objects=$(aws s3api list-objects-v2 --bucket "$TEE_STATE_BUCKET" --prefix "$state_key" --output json)
state_exists=$(jq -r --arg key "$state_key" 'any(.Contents[]?; .Key == $key)' <<< "$state_objects")
if [[ $state_exists == false ]]; then
  [[ $first == true ]] || {
    echo 'Published fleet is missing its TEE services state' >&2
    exit 1
  }
  printf 'true\n'
  exit 0
fi

# A previous attempt may have applied services and then failed before fleet publication.
# Read its outputs before deciding to use registrar count zero again.
bash "$root/deployer/bash/tee/apply_tee.sh" services "$fleet_id" "$output_dir" outputs >&2
outputs="$output_dir/services-outputs.json"
output_fleet=$(jq -r '.fleet_id.value // empty' "$outputs")
[[ -z $output_fleet || $output_fleet == "$fleet_id" ]] || {
  echo 'TEE services state belongs to another fleet' >&2
  exit 1
}
if jq -e --arg fleet "$fleet_id" '
  .fleet_id.value == $fleet and
  (.secret_arns.value["registrar/l1-private-key"] | type == "string") and
  (.cluster_name.value | type == "string") and
  (.registrar_service_name.value | type == "string")
' "$outputs" >/dev/null; then
  printf 'false\n'
  exit 0
fi

echo 'TEE services state has incomplete outputs; inspect it before retrying bootstrap' >&2
exit 1
