#!/usr/bin/env bash
# Build and compare the release artifacts before anything is published.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
output_dir=dist/tee-release
enclave_dir=dist/enclave-release

core_receipt="$output_dir/core.json"
[[ -f $core_receipt && -f $output_dir/ami-id ]] || {
  echo 'Run tee_release_prepare.sh first' >&2
  exit 2
}

PORTAL_ADDRESS=$(jq -er .portal "$core_receipt")
L1_CHAIN_ID=$(jq -er .l1ChainId "$core_receipt")
L2_TOKEN_ADDRESS=$(jq -er .token "$core_receipt")
ROLLUP_VERSION=$(jq -er .rollupVersion "$core_receipt")
export PORTAL_ADDRESS L1_CHAIN_ID L2_TOKEN_ADDRESS ROLLUP_VERSION

wait_for_builds() {
  local failed=0
  local pid

  for pid in "$@"; do
    wait "$pid" || failed=1
  done

  return "$failed"
}

# First wave: EIF and registrar each use Docker; host bundles build alongside.
corepack yarn deploy build_enclave "$enclave_dir/first" &
first_enclave_pid=$!

corepack yarn deploy build_tee_service_image registrar "$output_dir/registrar-build.json" &
registrar_pid=$!

(
  corepack yarn deploy build_tee_host_bundle "$output_dir/host-runtime.tar.gz"
  corepack yarn deploy build_tee_proxy_bundle "$output_dir/proxy.bundle"
) &
bundles_pid=$!

wait_for_builds "$first_enclave_pid" "$registrar_pid" "$bundles_pid"

# Second wave: rebuild the EIF independently and build the router image.
corepack yarn deploy build_enclave "$enclave_dir/second" &
second_enclave_pid=$!

corepack yarn deploy build_tee_service_image router "$output_dir/router-build.json" &
router_pid=$!

wait_for_builds "$second_enclave_pid" "$router_pid"

for file in source.commit context.json builder.json image.id measurements.json; do
  cmp "$enclave_dir/first/$file" "$enclave_dir/second/$file"
done

source_commit=$(git rev-parse HEAD)
[[ $(cat "$enclave_dir/first/source.commit") == "$source_commit" ]] || {
  echo 'EIF source differs from the checkout' >&2
  exit 2
}

# The release ID changes when any deployed artifact or pinned input changes.
fleet_id=$(cat "$output_dir/fleet-id")
core_sha=$(jq -er .sha256 "$output_dir/core-ref.json")
ami_id=$(cat "$output_dir/ami-id")
eif_sha=$(sha256sum "$enclave_dir/first/oxide.eif" | cut -d' ' -f1)
host_sha=$(sha256sum "$output_dir/host-runtime.tar.gz" | cut -d' ' -f1)
proxy_sha=$(sha256sum "$output_dir/proxy.bundle" | cut -d' ' -f1)
registrar_image_id=$(jq -er .imageId "$output_dir/registrar-build.json")
router_image_id=$(jq -er .imageId "$output_dir/router-build.json")

release_inputs=(
  "$fleet_id"
  "$source_commit"
  "$core_sha"
  "$ami_id"
  "$eif_sha"
  "$host_sha"
  "$proxy_sha"
  "$registrar_image_id"
  "$router_image_id"
)

suffix=$(printf '%s\0' "${release_inputs[@]}" | sha256sum | cut -c1-12)
enclave_id="enc-${fleet_id#flt-}-$suffix"

[[ $enclave_id =~ ^enc-[a-z0-9-]{1,27}$ ]] || {
  echo "Derived enclave ID is invalid: $enclave_id" >&2
  exit 2
}

printf '%s\n' "$enclave_id" > "$output_dir/enclave-id"

if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  printf 'enclave_id=%s\n' "$enclave_id" >> "$GITHUB_OUTPUT"
fi

printf 'Built enclave %s\n' "$enclave_id"
