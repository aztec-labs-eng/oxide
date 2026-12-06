#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 2 ]] || { echo 'usage: apply_snapshot_foundation CONFIG_JSON OUT_DIR' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/snapshot_common.sh
source "$(dirname "$0")/../lib/snapshot_common.sh"
snapshot_load "$1" "$2"
umask 077
jq '{aws_region,environment}' "$snapshot_config" > "$snapshot_out/foundation.tfvars.json"
snapshot_apply foundation "$snapshot_out/foundation.tfvars.json"
