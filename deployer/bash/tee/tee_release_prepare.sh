#!/usr/bin/env bash
# Check the checkout and the builder before building the host. A host release depends on no bridge.
set -euo pipefail

cd "$(dirname "$0")/../../.."
output_dir=dist/tee-release

fail() {
  echo "TEE release preparation: $*" >&2
  exit 2
}

require_env() {
  [[ -n ${!1:-} ]] || fail "$1 is required"
}

for name in ENCLAVE_RELEASE_BUCKET EXPECTED_BUILDX_VERSION EXPECTED_NITRO_BLOBS_SHA256; do
  require_env "$name"
done

[[ -z ${GITHUB_REF:-} ]] || bash deployer/bash/shared/ci_ref_allowed.sh "$GITHUB_REF" ||
  fail "TEE releases must run from a ref in the $TARGET_ENVIRONMENT profile's ciAllowedRefs (main by default)"

source_commit=$(git rev-parse HEAD)
[[ -z ${GITHUB_SHA:-} || $GITHUB_SHA == "$source_commit" ]] ||
  fail 'Checkout differs from the workflow commit'

[[ -z $(git status --porcelain --untracked-files=all) ]] ||
  fail 'TEE release requires a clean, committed source tree'

for tool in docker nitro-cli aws jq sha256sum; do
  command -v "$tool" >/dev/null || fail "Missing $tool"
done

[[ $(nproc) -ge 8 ]] || fail 'TEE builder needs at least 8 CPUs'
nproc
free -h
df -h .

rm -rf -- "$output_dir" dist/enclave-release
mkdir -p "$output_dir"
printf 'Prepared host build of %s\n' "$source_commit"
