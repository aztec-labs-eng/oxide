#!/usr/bin/env bash
# Build and compare the release artifacts before anything is published.
set -euo pipefail

cd "$(dirname "$0")/../../.."
output_dir=dist/tee-release
enclave_dir=dist/enclave-release

[[ -d $output_dir ]] || {
  echo 'Run tee_release_prepare.sh first' >&2
  exit 2
}

wait_for_builds() {
  local failed=0
  local pid

  for pid in "$@"; do
    wait "$pid" || failed=1
  done

  return "$failed"
}

# Build the host artifacts; service images have their own release path.
corepack yarn deploy build_enclave "$enclave_dir/first" --cache &
first_enclave_pid=$!

(
  corepack yarn deploy build_tee_host_bundle "$output_dir/host-runtime.tar.gz"
  corepack yarn deploy build_tee_proxy_bundle "$output_dir/proxy.bundle"
) &
bundles_pid=$!

wait_for_builds "$first_enclave_pid" "$bundles_pid"

# Rebuild the EIF independently to compare measurements and build identity.
corepack yarn deploy build_enclave "$enclave_dir/second"

for file in source.commit builder.json image.id measurements.json; do
  cmp "$enclave_dir/first/$file" "$enclave_dir/second/$file"
done

source_commit=$(git rev-parse HEAD)
[[ $(cat "$enclave_dir/first/source.commit") == "$source_commit" ]] || {
  echo 'EIF source differs from the checkout' >&2
  exit 2
}

# The enclave ID names what the hosts run: the enclave PCR0 and the host bundles. It leaves out the source commit and
# the EIF file hash, which change on every build (the EIF metadata records the build time) while the enclave stays the
# same, so an unchanged build reuses its published release. A release belongs to no fleet and no bridge: every fleet
# of a bridge factory whose TeeRegistry accepts this PCR0 can run it.
pcr0=$(jq -er '.PCR0 | select(test("^[0-9a-fA-F]{96}$"))' "$enclave_dir/first/measurements.json")
host_sha=$(sha256sum "$output_dir/host-runtime.tar.gz" | cut -d' ' -f1)
proxy_sha=$(sha256sum "$output_dir/proxy.bundle" | cut -d' ' -f1)

release_inputs=(
  "${pcr0,,}"
  "$host_sha"
  "$proxy_sha"
)

suffix=$(printf '%s\0' "${release_inputs[@]}" | sha256sum | cut -c1-12)
enclave_id="enc-$suffix"

[[ $enclave_id =~ ^enc-[a-f0-9]{12}$ ]] || {
  echo "Derived enclave ID is invalid: $enclave_id" >&2
  exit 2
}

printf '%s\n' "$enclave_id" > "$output_dir/enclave-id"

if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  printf 'enclave_id=%s\n' "$enclave_id" >> "$GITHUB_OUTPUT"
fi

printf 'Built enclave %s\n' "$enclave_id"
