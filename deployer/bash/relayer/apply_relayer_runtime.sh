#!/usr/bin/env bash
set -euo pipefail
[[ $# -ge 2 && $# -le 3 ]] || { echo 'usage: apply_relayer_runtime CONFIG_JSON OUT_DIR [all|plan|apply-plan]' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/relayer_common.sh
source "$(dirname "$0")/../lib/relayer_common.sh"
relayer_load "$1" "$2"
phase=${3:-all}
[[ $phase == all || $phase == plan || $phase == apply-plan ]]
umask 077
relayer_refresh_outputs foundation
relayer_tf_init runtime
project="$relayer_root/infra/relayer/runtime"
relayer_tf_outputs runtime > "$relayer_out/runtime-previous.json"
existing=$(jq 'length' "$relayer_out/runtime-previous.json")
if [[ $existing -gt 0 ]]; then
  relayer_check_outputs runtime "$relayer_out/runtime-previous.json" previous
fi
plan="$relayer_out/runtime.tfplan"
if [[ $phase != apply-plan ]]; then
  digest=$(jq -er '.digest' "$relayer_out/relayer-image.json")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid image digest' >&2; exit 1; }
  # The host probe checks the cursors of the Portals that relayer_check_inputs selected.
  jq --arg bucket "$relayer_bucket" --arg key "$relayer_foundation_key" --arg digest "$digest" \
    --slurpfile preflight "$relayer_out/relayer-preflight.json" \
    '
      {aws_region,environment,relayer_id,instance_type,host_az_index,volume_size_gb,
       root_volume_size_gb,allow_unprofitable,alarm_topic_arn,cursor_age_alarm_seconds,
       disk_free_alarm_gb,portal,major_version,rollup_version,manifest_url,policy,aztec_node_url_parameter} |
      with_entries(select(.value != null)) +
      {foundation_state_bucket:$bucket,foundation_state_key:$key,image_digest:$digest,
       served_portals:($preflight[0].servedPortals // error("relayer-preflight.json has no servedPortals"))}
    ' "$relayer_config" > "$relayer_out/runtime.tfvars.json"
  terraform -chdir="$project" plan -input=false -lock-timeout=5m \
    -var-file="$relayer_out/runtime.tfvars.json" -out="$plan"
  if [[ $phase == plan ]]; then echo "Saved $plan"; exit 0; fi
else
  [[ -f $plan ]] || { echo 'Saved runtime plan missing' >&2; exit 1; }
fi
terraform -chdir="$project" apply -input=false -lock-timeout=5m "$plan"
relayer_tf_outputs runtime > "$relayer_out/runtime-outputs.json"
relayer_check_outputs runtime "$relayer_out/runtime-outputs.json"
