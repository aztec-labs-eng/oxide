#!/usr/bin/env bash
# Publish one host release, then simulate PCR0 approval against that record.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
output_dir=dist/tee-release
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"

corepack yarn deploy publish_host_release "$output_dir" "$ENCLAVE_RELEASE_BUCKET" \
  > "$output_dir/host-ref.json"
corepack yarn deploy tee_pcr0_approval simulate "$output_dir/host-ref.json" \
  > "$output_dir/approval-simulation.json"

jq -e --slurpfile bridge "$output_dir/bridge.json" \
  '(.portalCodeHash | ascii_downcase) == ($bridge[0].portalDeployment.codeHash | ascii_downcase)' \
  "$output_dir/approval-simulation.json" >/dev/null

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    echo '### Host release reference'
    echo '```json'
    cat "$output_dir/host-ref.json"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi
