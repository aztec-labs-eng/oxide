#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 1 ]] || { echo 'usage: build_relayer_image OUT_DIR' >&2; exit 2; }
# shellcheck source=tools/deploy/bash/lib/relayer_common.sh
source "$(dirname "$0")/../lib/relayer_common.sh"
mkdir -p "$1"
out=$(cd "$1" && pwd -P)
cd "$relayer_root"
commit=$(git rev-parse HEAD)
[[ $commit =~ ^[0-9a-f]{40}$ ]]
tag="oxide-relayer:build-$commit"
bash tools/deploy/bash/relayer/prepare-relayer-image.sh
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load \
  --file yarn-project/oxide-relayer/Dockerfile --build-arg "GIT_SHA=$commit" \
  --build-arg "OXIDE_RELAYER_VERSION=${commit:0:12}" --iidfile "$out/relayer-image-id" \
  --tag "$tag" .
image_id=$(cat "$out/relayer-image-id")
[[ $image_id =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Docker did not return an image ID' >&2; exit 1; }
docker run --rm --platform linux/amd64 "$tag" --version
jq -n --arg sourceCommit "$commit" --arg tag "$tag" --arg imageId "$image_id" \
  '{sourceCommit:$sourceCommit,tag:$tag,imageId:$imageId}' > "$out/relayer-build.json"
