#!/usr/bin/env bash
# Simulate owner approval, prepare the deployment lock, and record the handoff.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
output_dir=dist/tee-release

portal=$(jq -er .portal "$output_dir/core.json")
EXPECTED_PORTAL_ADDRESS="$portal" npm run --silent deploy -- tee_pcr0_approval \
  simulate "$output_dir/manifest-receipt.json" \
  > "$output_dir/approval-simulation.json"

manifest_uri=$(jq -er '.manifest | "s3://\(.bucket)/\(.key)"' \
  "$output_dir/manifest-receipt.json")
manifest_version=$(jq -er .manifest.versionId "$output_dir/manifest-receipt.json")
manifest_sha=$(jq -er .manifest.sha256 "$output_dir/manifest-receipt.json")

lock_args=(
  --enclave-id "$(cat "$output_dir/enclave-id")"
  --environment "$(jq -er .environment "$output_dir/core.json")"
  --manifest-uri "$manifest_uri"
  --manifest-version-id "$manifest_version"
  --expected-manifest-sha256 "$manifest_sha"
  --bundle-receipt "$output_dir/bundle-receipt.json"
  --ami-id "$(cat "$output_dir/ami-id")"
  --output "$output_dir/lock.json"
)

lock_args+=(--publish-lock)
npm run --silent deploy -- prepare_lock "${lock_args[@]}" \
  > "$output_dir/lock-ref.json"

source_commit=$(git rev-parse HEAD)

for receipt in manifest-receipt bundle-receipt registrar-image router-image; do
  jq -e --arg commit "$source_commit" \
    '.sourceCommit == $commit' "$output_dir/$receipt.json" > /dev/null
done

lock_sha=$(sha256sum "$output_dir/lock.json" | cut -d' ' -f1)

jq -n -S \
  --arg fleetId "$(cat "$output_dir/fleet-id")" \
  --arg enclaveId "$(cat "$output_dir/enclave-id")" \
  --arg environment "$(jq -er .environment "$output_dir/core.json")" \
  --arg sourceCommit "$source_commit" \
  --arg amiId "$(cat "$output_dir/ami-id")" \
  --arg lockSha256 "$lock_sha" \
  --slurpfile coreRef "$output_dir/core-ref.json" \
  --slurpfile enclave "$output_dir/manifest-receipt.json" \
  --slurpfile bundles "$output_dir/bundle-receipt.json" \
  --slurpfile registrar "$output_dir/registrar-image.json" \
  --slurpfile router "$output_dir/router-image.json" \
  --slurpfile lockRef "$output_dir/lock-ref.json" \
  --slurpfile approval "$output_dir/approval-simulation.json" \
  '{
    schemaVersion: 2,
    environment: $environment,
    fleetId: $fleetId,
    enclaveId: $enclaveId,
    sourceCommit: $sourceCommit,
    amiId: $amiId,
    coreReceipt: $coreRef[0],
    enclave: $enclave[0],
    bundles: $bundles[0],
    images: {registrar: $registrar[0], router: $router[0]},
    lock: {sha256: $lockSha256, s3: $lockRef[0]},
    approvalSimulation: $approval[0]
  }' > "$output_dir/release-receipt.json"

npm run --silent deploy -- publish_tee_receipt \
  "$output_dir/release-receipt.json" "$ENCLAVE_RELEASE_BUCKET" \
  > "$output_dir/release-receipt-ref.json"

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    echo '### TEE release receipt'
    echo '```json'
    cat "$output_dir/release-receipt.json"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi
