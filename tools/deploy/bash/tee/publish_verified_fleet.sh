#!/usr/bin/env bash
# Record a fleet only after Terraform outputs and runtime readiness agree.
set -euo pipefail

[[ $# == 2 ]] || { echo 'usage: publish_verified_fleet.sh FLEET_ID OUT_DIR' >&2; exit 2; }
root=$(cd "$(dirname "$0")/../../../.." && pwd -P)
fleet_id=$1
output_dir=$2
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"

bash "$root/tools/deploy/bash/tee/apply_tee.sh" platform "$fleet_id" "$output_dir" outputs
bash "$root/tools/deploy/bash/tee/apply_tee.sh" services "$fleet_id" "$output_dir" outputs
bash "$root/tools/deploy/bash/tee/apply_tee.sh" releases "$fleet_id" "$output_dir" outputs

ready=false
for ((attempt = 1; attempt <= 60; attempt++)); do
  if bash "$root/tools/deploy/bash/tee/verify_tee_fleet.sh" "$fleet_id" "$output_dir"; then
    ready=true
    break
  fi
  if (( attempt < 60 )); then sleep 30; fi
done
[[ $ready == true ]] || { echo 'Fleet readiness did not pass; current.json is unchanged' >&2; exit 1; }
node "$root/tools/deploy/dist/cli.js" publish_fleet "$fleet_id" "$output_dir" "$ENCLAVE_RELEASE_BUCKET" \
  > "$output_dir/fleet-ref.json"
cat "$output_dir/fleet-ref.json"
