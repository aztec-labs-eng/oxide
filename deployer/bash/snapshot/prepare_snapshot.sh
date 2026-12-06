#!/usr/bin/env bash
# Writes the deployment config of one v5 snapshot rollup from the environment profile and the release inputs.
set -euo pipefail
[[ $# -eq 7 ]] || {
  echo 'usage: prepare_snapshot CONFIG_JSON OUT_DIR ROLLUP_VERSION V5_COMMIT ARCHIVE_KEY ARCHIVE_SHA256 PINNED_BLOCK' >&2
  exit 2
}
# shellcheck source=deployer/bash/lib/snapshot_common.sh
source "$(dirname "$0")/../lib/snapshot_common.sh"
config=$1 out=$2 rollup_version=$3 commit=$4 archive_key=$5 archive_sha256=$6 pinned_block=$7
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Invalid environment: $TARGET_ENVIRONMENT" >&2; exit 2; }
[[ $pinned_block =~ ^[1-9][0-9]{0,15}$ ]] || { echo 'pinned_block must be a positive integer' >&2; exit 2; }
profile="$snapshot_root/environments/profiles/$TARGET_ENVIRONMENT.json"

# The accounts that aws/accounts bootstraps publish the zone and wildcard certificate under these prefixes.
case $TARGET_ENVIRONMENT in
  v6-prod) dns_parameter_prefix=/oxide/prod/shared/fleet ;;
  v6-staging) dns_parameter_prefix=/oxide/staging/shared/fleet ;;
  *) echo "No snapshot DNS parameters for $TARGET_ENVIRONMENT" >&2; exit 2 ;;
esac

account=$(jq -er .accountId "$profile")
caller=$(aws sts get-caller-identity --query Account --output text)
[[ $caller == "$account" ]] || { echo "The AWS credentials select account $caller, not $account." >&2; exit 1; }

mkdir -p "$(dirname "$config")"
umask 077
jq -n --slurpfile profile "$profile" --arg environment "$TARGET_ENVIRONMENT" \
  --arg rollup_version "$rollup_version" --arg v5_commit "$commit" --arg archive_key "$archive_key" \
  --arg archive_sha256 "$archive_sha256" --argjson pinned_block "$pinned_block" \
  --arg dns_parameter_prefix "$dns_parameter_prefix" --arg alarm_topic_arn "${SNAPSHOT_ALARM_TOPIC_ARN:-}" '
    $profile[0] as $p |
    {
      environment: $environment,
      aws_region: $p.region,
      state_bucket: $p.rootStateBucket,
      l1_chain_id: $p.chain.chainId,
      rollup_version: $rollup_version,
      v5_commit: $v5_commit,
      archive_key: $archive_key,
      archive_sha256: $archive_sha256,
      pinned_block: $pinned_block,
      dns_parameter_prefix: $dns_parameter_prefix
    } + (if $alarm_topic_arn == "" then {} else {alarm_topic_arn: $alarm_topic_arn} end)
  ' > "$config"
snapshot_load "$config" "$out"
