#!/usr/bin/env bash
# Publish the already built EIF and host bundles.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
output_dir=dist/tee-release
enclave_dir=dist/enclave-release

: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"

enclave_id=$(cat "$output_dir/enclave-id")

corepack yarn deploy publish_enclave \
  "$enclave_dir/first" "$enclave_dir/second" \
  "$ENCLAVE_RELEASE_BUCKET" "$output_dir/eif-ref.json"

corepack yarn deploy publish_tee_host_bundles \
  "$ENCLAVE_RELEASE_BUCKET" \
  "$output_dir/host-runtime.tar.gz" "$output_dir/proxy.bundle" \
  > "$output_dir/bundle-receipt.json"

printf 'Published artifacts for %s\n' "$enclave_id"
