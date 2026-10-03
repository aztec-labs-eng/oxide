#!/usr/bin/env bash
# Validate the bridge's Etherplan workspace and select its backend region.
set -euo pipefail

cd "$(dirname "$0")/../../../.."

: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${BRIDGE_ID:?BRIDGE_ID is required}"
: "${WORKSPACE:?WORKSPACE is required}"

workspace=$(bash tools/deploy/bash/etherplan/etherplan_workspace.sh \
  "$TARGET_ENVIRONMENT" "$BRIDGE_ID")

[[ $workspace == "$WORKSPACE" ]] || {
  echo 'Bridge workspace does not match its environment and bridge ID' >&2
  exit 2
}

region=$(jq -er '.region' "etherplan/backends/$TARGET_ENVIRONMENT.json")
[[ $region != REPLACE_* ]] || {
  echo 'Fill in the Etherplan backend region' >&2
  exit 2
}
[[ $region =~ ^[a-z][a-z0-9-]*-[0-9]+$ ]] || {
  echo 'Invalid Etherplan backend region' >&2
  exit 2
}

if [[ -n ${GITHUB_ENV:-} ]]; then
  printf 'ETHERPLAN_REGION=%s\n' "$region" >> "$GITHUB_ENV"
fi

printf 'Etherplan backend: %s in %s\n' "$workspace" "$region"
