#!/usr/bin/env bash
# Publish one host release.
set -euo pipefail

cd "$(dirname "$0")/../../.."
output_dir=dist/tee-release
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"

corepack yarn deploy publish_host_release "$output_dir" "$ENCLAVE_RELEASE_BUCKET" \
  > "$output_dir/host-ref.json"

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    echo '### Host release reference'
    echo '```json'
    cat "$output_dir/host-ref.json"
    echo '```'
    echo
    echo "PCR0: \`$(jq -er .PCR0 dist/enclave-release/first/measurements.json)\`"
  } >> "$GITHUB_STEP_SUMMARY"
fi
