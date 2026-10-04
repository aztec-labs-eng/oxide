#!/usr/bin/env bash
set -euo pipefail
[[ $# -ge 2 && $# -le 5 ]] || { echo 'usage: apply_relayer_runtime CONFIG_JSON OUT_DIR [all|plan|apply-plan] [preserve|on|off] [reuse-image]' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/relayer_common.sh
source "$(dirname "$0")/../lib/relayer_common.sh"
relayer_load "$1" "$2"
phase=${3:-all}
submission=${4:-preserve}
image_mode=${5:-published-image}
[[ $phase == all || $phase == plan || $phase == apply-plan ]]
[[ $submission == preserve || $submission == on || $submission == off ]]
[[ $image_mode == published-image || $image_mode == reuse-image ]]
umask 077
relayer_refresh_outputs foundation
relayer_tf_init runtime
project="$relayer_root/infra/relayer/runtime"
relayer_tf_outputs runtime > "$relayer_out/runtime-previous.json"
existing=$(jq 'length' "$relayer_out/runtime-previous.json")
if [[ $existing -gt 0 ]]; then
  relayer_check_outputs runtime "$relayer_out/runtime-previous.json"
fi
plan="$relayer_out/runtime.tfplan"
if [[ $phase != apply-plan ]]; then
  if [[ $image_mode == reuse-image ]]; then
    [[ $existing -gt 0 ]] || { echo 'Cannot reuse image before runtime exists' >&2; exit 1; }
    image_uri=$(jq -er '.image_uri.value' "$relayer_out/runtime-previous.json")
    digest=${image_uri##*@}
  else
    digest=$(jq -er '.digest' "$relayer_out/relayer-image.json")
  fi
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid image digest' >&2; exit 1; }
  enabled=false
  # Not `jq -e`: it exits 1 when the value is false, which aborts image updates before activation.
  if [[ $existing -gt 0 ]]; then enabled=$(jq -r '.submission_enabled.value' "$relayer_out/runtime-previous.json"); fi
  [[ $enabled == true || $enabled == false ]] || { echo 'Invalid submission_enabled in runtime state' >&2; exit 1; }
  case "$submission" in on) enabled=true ;; off) enabled=false ;; esac
  jq --arg bucket "$relayer_bucket" --arg key "$relayer_foundation_key" --arg digest "$digest" \
    --argjson enabled "$enabled" '
      {aws_region,environment,relayer_id,instance_type,host_az_index,volume_size_gb,
       root_volume_size_gb,aztec_api_key_enabled,allow_unprofitable,alarm_topic_arn,cursor_age_alarm_seconds,
       disk_free_alarm_gb,portal_address,catalog_bucket,catalog_prefix,aztec_node_url_parameter,
       catalog_kms_key_arn,receipts,deployment_env_manifest_url} |
      with_entries(select(.value != null)) +
      {foundation_state_bucket:$bucket,foundation_state_key:$key,image_digest:$digest,submission_enabled:$enabled}
    ' "$relayer_config" > "$relayer_out/runtime.tfvars.json"
  terraform -chdir="$project" plan -input=false -lock-timeout=5m \
    -var-file="$relayer_out/runtime.tfvars.json" -out="$plan"
  if [[ $phase == plan ]]; then echo "Saved $plan"; exit 0; fi
else
  [[ -f $plan ]] || { echo 'Saved runtime plan missing' >&2; exit 1; }
fi
relayer_guard_plan runtime "$plan"
terraform -chdir="$project" apply -input=false -lock-timeout=5m "$plan"
relayer_tf_outputs runtime > "$relayer_out/runtime-outputs.json"
relayer_check_outputs runtime "$relayer_out/runtime-outputs.json"
