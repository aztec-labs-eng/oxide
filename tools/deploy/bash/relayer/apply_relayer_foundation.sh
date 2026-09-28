#!/usr/bin/env bash
set -euo pipefail
[[ $# -ge 2 && $# -le 3 ]] || { echo 'usage: apply_relayer_foundation CONFIG_JSON OUT_DIR [all|plan|apply-plan]' >&2; exit 2; }
# shellcheck source=tools/deploy/bash/lib/relayer_common.sh
source "$(dirname "$0")/../lib/relayer_common.sh"
relayer_load "$1" "$2"
phase=${3:-all}
[[ $phase == all || $phase == plan || $phase == apply-plan ]] || exit 2
umask 077
relayer_tf_init foundation
project="$relayer_root/infra/relayer/foundation"
relayer_tf_outputs foundation > "$relayer_out/foundation-previous.json"
if [[ $(jq 'length' "$relayer_out/foundation-previous.json") -gt 0 ]]; then
  relayer_check_outputs foundation "$relayer_out/foundation-previous.json"
fi
plan="$relayer_out/foundation.tfplan"
if [[ $phase != apply-plan ]]; then
  jq '{aws_region,environment,relayer_id,vpc_cidr,availability_zones,egress_tcp_ports,log_retention_days} |
      with_entries(select(.value != null))' "$relayer_config" > "$relayer_out/foundation.tfvars.json"
  terraform -chdir="$project" plan -input=false -lock-timeout=5m \
    -var-file="$relayer_out/foundation.tfvars.json" -out="$plan"
  if [[ $phase == plan ]]; then echo "Saved $plan"; exit 0; fi
else
  [[ -f $plan ]] || { echo 'Saved foundation plan missing' >&2; exit 1; }
fi
relayer_guard_plan foundation "$plan"
terraform -chdir="$project" apply -input=false -lock-timeout=5m "$plan"
relayer_tf_outputs foundation > "$relayer_out/foundation-outputs.json"
relayer_check_outputs foundation "$relayer_out/foundation-outputs.json"
