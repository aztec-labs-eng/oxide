#!/usr/bin/env bash
# Publish the already built EIF, bundles, and service images.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
output_dir=dist/tee-release
enclave_dir=dist/enclave-release

: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"
: "${TEE_REGISTRAR_ECR_REPOSITORY:?TEE_REGISTRAR_ECR_REPOSITORY is required}"
: "${TEE_ROUTER_ECR_REPOSITORY:?TEE_ROUTER_ECR_REPOSITORY is required}"

enclave_id=$(cat "$output_dir/enclave-id")

npm run deploy -- publish_enclave \
  "$enclave_dir/first" "$enclave_dir/second" \
  "$ENCLAVE_RELEASE_BUCKET" "$output_dir/manifest-receipt.json"

npm run --silent deploy -- publish_tee_host_bundles \
  "$ENCLAVE_RELEASE_BUCKET" \
  "$output_dir/host-runtime.tar.gz" "$output_dir/proxy.bundle" \
  > "$output_dir/bundle-receipt.json"

npm run --silent deploy -- publish_tee_service_image \
  "$output_dir/registrar-build.json" \
  "$TEE_REGISTRAR_ECR_REPOSITORY" "$enclave_id" \
  > "$output_dir/registrar-image.json"

npm run --silent deploy -- publish_tee_service_image \
  "$output_dir/router-build.json" \
  "$TEE_ROUTER_ECR_REPOSITORY" "$enclave_id" \
  > "$output_dir/router-image.json"

printf 'Published artifacts for %s\n' "$enclave_id"
