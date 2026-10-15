#!/usr/bin/env bash
# Build one Docker image and convert it to one EIF. No S3 or contract writes.
set -euo pipefail

cd "$(dirname "$0")/../../.."
[[ $# -eq 1 || ( $# -eq 2 && $2 == --cache ) ]] || {
  echo 'usage: build_enclave.sh OUTPUT_DIR [--cache]' >&2
  exit 2
}
output_dir=$1
mkdir -p "$output_dir"

fail() { echo "enclave build: $*" >&2; exit 1; }
require() { [[ -n ${!1:-} ]] || fail "$1 is required"; }
expect() { [[ $2 == "$3" ]] || fail "$1: got '$2', expected '$3'"; }

for name in PORTAL_ADDRESS L1_CHAIN_ID L2_TOKEN_ADDRESS ROLLUP_VERSION \
            EXPECTED_DOCKER_VERSION EXPECTED_BUILDX_VERSION \
            EXPECTED_BUILDKIT_VERSION EXPECTED_NITRO_CLI_VERSION \
            EXPECTED_NITRO_BLOBS_SHA256; do
  require "$name"
done
[[ $PORTAL_ADDRESS =~ ^0x[[:xdigit:]]{40}$ ]] || fail 'PORTAL_ADDRESS must be 20 bytes'
[[ $L2_TOKEN_ADDRESS =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'L2_TOKEN_ADDRESS must be 32 bytes'
[[ $L1_CHAIN_ID =~ ^[1-9][0-9]*$ ]] || fail 'L1_CHAIN_ID must be positive decimal'
[[ $ROLLUP_VERSION =~ ^(0|[1-9][0-9]*)$ ]] || fail 'ROLLUP_VERSION must be nonnegative decimal'
PORTAL_ADDRESS=${PORTAL_ADDRESS,,}
L2_TOKEN_ADDRESS=${L2_TOKEN_ADDRESS,,}
[[ -z $(git status --porcelain --untracked-files=all) ]] || fail 'source tree must be clean and committed'
git rev-parse HEAD > "$output_dir/source.commit"
expect 'host' "$(uname -s)/$(uname -m)" 'Linux/x86_64'

docker_platform=$(docker info --format '{{.OSType}}/{{.Architecture}}')
[[ $docker_platform == linux/x86_64 || $docker_platform == linux/amd64 ]] || fail "Docker daemon is $docker_platform; need native linux/amd64"
docker_version=$(docker version --format '{{.Server.Version}}')
buildx_output=$(docker buildx version)
[[ $buildx_output =~ v[0-9]+\.[0-9]+\.[0-9]+ ]] || fail 'cannot read buildx version'
buildx_version=${BASH_REMATCH[0]}
buildkit_output=$(docker buildx inspect --bootstrap)
[[ $buildkit_output =~ Build[Kk]it([[:space:]]+version)?:[[:space:]]*v?([0-9]+\.[0-9]+\.[0-9]+) ]] || fail 'cannot read BuildKit version'
buildkit_version=${BASH_REMATCH[2]}
nitro_output=$(nitro-cli --version)
[[ $nitro_output =~ [0-9]+\.[0-9]+\.[0-9]+ ]] || fail 'cannot read Nitro CLI version'
nitro_version=${BASH_REMATCH[0]}

blobs=/usr/share/nitro_enclaves/blobs
[[ -d $blobs && -n $(find "$blobs" -type f -print -quit) ]] || fail "no Nitro blobs in $blobs"
# Include both paths and file hashes in the fingerprint. Use the same command
# when provisioning the runner to set EXPECTED_NITRO_BLOBS_SHA256.
blobs_sha256=$(find "$blobs" -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
expect 'Docker Engine' "$docker_version" "$EXPECTED_DOCKER_VERSION"
expect 'buildx' "$buildx_version" "$EXPECTED_BUILDX_VERSION"
expect 'BuildKit' "$buildkit_version" "$EXPECTED_BUILDKIT_VERSION"
expect 'Nitro CLI' "$nitro_version" "$EXPECTED_NITRO_CLI_VERSION"
expect 'Nitro blobs' "$blobs_sha256" "$EXPECTED_NITRO_BLOBS_SHA256"

jq -n -S \
  --arg dockerEngine "$docker_version" --arg buildx "$buildx_version" \
  --arg buildkit "$buildkit_version" --arg nitroCli "$nitro_version" \
  --arg nitroBlobsSha256 "$blobs_sha256" \
  '{dockerEngine: $dockerEngine, buildx: $buildx, buildkit: $buildkit,
    nitroCli: $nitroCli, nitroBlobsSha256: $nitroBlobsSha256}' \
  > "$output_dir/builder.json"

jq -n -S \
  --arg portal "$PORTAL_ADDRESS" --arg chain "$L1_CHAIN_ID" \
  --arg token "$L2_TOKEN_ADDRESS" --arg rollup "$ROLLUP_VERSION" \
  '{PORTAL_ADDRESS: $portal, L1_CHAIN_ID: $chain,
    L2_TOKEN_ADDRESS: $token, ROLLUP_VERSION: $rollup}' \
  > "$output_dir/context.json"

image_tag="oxide-enclave-release:build-$$"
# Import cache only for the first build. The second build remains independent
# and exports its freshly built layers for the next release run.
# shellcheck source=deployer/bash/shared/image_build_cache.sh
source deployer/bash/shared/image_build_cache.sh
image_build_cache_args enclave
cache_args=(--no-cache "${IMAGE_BUILD_CACHE_TO_ARGS[@]}")
if [[ ${2:-} == --cache && ${#IMAGE_BUILD_CACHE_FROM_ARGS[@]} -gt 0 ]]; then
  cache_args=("${IMAGE_BUILD_CACHE_FROM_ARGS[@]}")
fi
docker buildx build --platform linux/amd64 --output type=docker,rewrite-timestamp=true "${cache_args[@]}" --pull \
  --progress plain --file enclave/Dockerfile \
  --iidfile "$output_dir/image.id" --tag "$image_tag" \
  --build-arg SOURCE_DATE_EPOCH=0 \
  --build-arg "PORTAL_ADDRESS=$PORTAL_ADDRESS" \
  --build-arg "L1_CHAIN_ID=$L1_CHAIN_ID" \
  --build-arg "L2_TOKEN_ADDRESS=$L2_TOKEN_ADDRESS" \
  --build-arg "ROLLUP_VERSION=$ROLLUP_VERSION" .

nitro-cli build-enclave --docker-uri "$image_tag" \
  --output-file "$output_dir/oxide.eif" > "$output_dir/build-output.txt"
nitro-cli describe-eif --eif-path "$output_dir/oxide.eif" |
  jq -S -e '.Measurements | {PCR0, PCR1, PCR2} |
    select(all(.[]; type == "string" and test("^[0-9A-Fa-f]{96}$")))' \
    > "$output_dir/measurements.json"
[[ -s $output_dir/measurements.json ]] || fail 'Nitro CLI returned no valid PCR0/1/2'
echo "Built $output_dir/oxide.eif with PCR0 $(jq -r .PCR0 "$output_dir/measurements.json")"
