#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 2 ]] || { echo 'usage: apply_snapshot_runtime CONFIG_JSON OUT_DIR' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/snapshot_common.sh
source "$(dirname "$0")/../lib/snapshot_common.sh"
snapshot_load "$1" "$2"
umask 077
snapshot_refresh_outputs foundation
bucket=$(jq -er '.archive_bucket.value' "$snapshot_out/foundation-outputs.json")
key=$(jq -er '.archive_key' "$snapshot_config")
sha256=$(jq -er '.archive_sha256' "$snapshot_config")

# An operator uploads the archive and its checksum file; the host checks the archive against the release.
aws s3api head-object --region "$snapshot_region" --bucket "$bucket" --key "$key" > /dev/null ||
  { echo "s3://$bucket/$key is missing" >&2; exit 1; }
recorded=$(aws s3 cp --region "$snapshot_region" --only-show-errors "s3://$bucket/$key.sha256" - | awk 'NR == 1 { print $1 }')
[[ $recorded == "$sha256" ]] || { echo "s3://$bucket/$key.sha256 does not record $sha256" >&2; exit 1; }

digest=$(jq -er '.digest' "$snapshot_out/snapshot-image.json")
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid image digest' >&2; exit 1; }
jq --arg bucket "$snapshot_bucket" --arg key "$snapshot_foundation_key" --arg digest "$digest" '
  {aws_region,environment,rollup_version,archive_key,archive_sha256,pinned_block,dns_parameter_prefix,alarm_topic_arn} |
  with_entries(select(.value != null)) +
  {foundation_state_bucket:$bucket,foundation_state_key:$key,image_digest:$digest}
' "$snapshot_config" > "$snapshot_out/runtime.tfvars.json"
snapshot_apply runtime "$snapshot_out/runtime.tfvars.json"
