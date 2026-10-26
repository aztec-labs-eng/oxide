#!/usr/bin/env bash
# Apply only the Terraform roots affected by selected catalog overrides.
set -euo pipefail

[[ $# == 2 ]] || { echo 'usage: update_tee_fleet.sh FLEET_ID OUT_DIR' >&2; exit 2; }
root=$(cd "$(dirname "$0")/../../.." && pwd -P)
fleet_id=$1
output_dir=$2
bash "$root/deployer/bash/tee/prepare_tee_tfvars.sh" platform "$fleet_id" "$output_dir"
changes="$output_dir/changes.json"
[[ $(jq -r .first "$changes") == false ]] || { echo 'Update needs an existing current.json' >&2; exit 1; }
host_changed=$(jq -r .host "$changes")
services_changed=$(jq -r '.bridgeFactory or .host or .services' "$changes")
[[ $services_changed == true ]] || {
  echo 'No component selection changed' >&2; exit 1;
}
if [[ $host_changed == true ]]; then
  # releases checks that the existing registrar is running; this is a fresh output directory.
  bash "$root/deployer/bash/tee/apply_tee.sh" services "$fleet_id" "$output_dir" outputs
  bash "$root/deployer/bash/tee/apply_tee.sh" releases "$fleet_id" "$output_dir"
fi
bash "$root/deployer/bash/tee/apply_tee.sh" services "$fleet_id" "$output_dir" all 1
if [[ $host_changed == true ]]; then
  ready=false
  for ((attempt = 1; attempt <= 60; attempt++)); do
    if bash "$root/deployer/bash/tee/verify_tee_fleet.sh" "$fleet_id" "$output_dir"; then
      ready=true
      break
    fi
    if (( attempt < 60 )); then sleep 30; fi
  done
  [[ $ready == true ]] || { echo 'New host was not ready; old pool is retained' >&2; exit 1; }
  TEE_RETAIN_PREVIOUS_HOST=0 bash "$root/deployer/bash/tee/apply_tee.sh" \
    releases "$fleet_id" "$output_dir"
  TEE_RETAIN_PREVIOUS_HOST=0 bash "$root/deployer/bash/tee/apply_tee.sh" \
    services "$fleet_id" "$output_dir" all 1
fi
bash "$root/deployer/bash/tee/publish_verified_fleet.sh" "$fleet_id" "$output_dir"
