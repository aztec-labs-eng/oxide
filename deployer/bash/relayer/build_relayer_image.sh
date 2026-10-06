#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 1 || ( $# -eq 2 && $2 == --dependencies-ready ) ]] || {
  echo 'usage: build_relayer_image OUT_DIR [--dependencies-ready]' >&2
  exit 2
}
# shellcheck source=deployer/bash/lib/relayer_common.sh
source "$(dirname "$0")/../lib/relayer_common.sh"
mkdir -p "$1"
out=$(cd "$1" && pwd -P)
cd "$relayer_root"
commit=$(git rev-parse HEAD)
[[ $commit =~ ^[0-9a-f]{40}$ ]]
tag="oxide-relayer:build-$commit"
prepare_args=()
if [[ ${2:-} == --dependencies-ready ]]; then prepare_args+=(--dependencies-ready); fi
bash deployer/bash/relayer/prepare-relayer-image.sh "${prepare_args[@]}"
# shellcheck source=deployer/bash/shared/image_build_cache.sh
source deployer/bash/shared/image_build_cache.sh
image_build_cache_args relayer
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load \
  "${IMAGE_BUILD_CACHE_FROM_ARGS[@]}" "${IMAGE_BUILD_CACHE_TO_ARGS[@]}" \
  --file yarn-project/oxide-relayer/Dockerfile --build-arg "GIT_SHA=$commit" \
  --build-arg "OXIDE_RELAYER_VERSION=${commit:0:12}" --iidfile "$out/relayer-image-id" \
  --metadata-file "$out/relayer-image-metadata.json" \
  --tag "$tag" .
build_id=$(cat "$out/relayer-image-id")
[[ $build_id =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Docker did not return an image ID' >&2; exit 1; }
config_digest=$(jq -r '."containerimage.config.digest" // empty' "$out/relayer-image-metadata.json")
if [[ -z $config_digest ]]; then
  config_digest=$(bash deployer/bash/shared/image_config_digest.sh "$tag")
  expected_build_id=$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' \
    "$out/relayer-image-metadata.json")
else
  [[ $config_digest =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Invalid image config digest' >&2; exit 1; }
  expected_build_id=$config_digest
fi
[[ $build_id == "$expected_build_id" ]] || { echo 'BuildKit image ID differs from build metadata' >&2; exit 1; }
image_id=$config_digest
local_id=$(docker image inspect "$tag" --format '{{.Id}}')
[[ $local_id =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Docker did not return a local image ID' >&2; exit 1; }
docker run --rm --platform linux/amd64 "$tag" --version
jq -n --arg sourceCommit "$commit" --arg tag "$tag" --arg imageId "$image_id" \
  --arg configDigest "$config_digest" --arg localId "$local_id" \
  '{sourceCommit:$sourceCommit,tag:$tag,imageId:$imageId,configDigest:$configDigest,localId:$localId}' \
  > "$out/relayer-build.json"
