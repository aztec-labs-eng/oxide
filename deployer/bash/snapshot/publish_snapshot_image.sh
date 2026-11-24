#!/usr/bin/env bash
# Pushes the image that the workflow's image job built to the foundation's ECR repository.
set -euo pipefail
[[ $# -eq 3 ]] || { echo 'usage: publish_snapshot_image CONFIG_JSON OUT_DIR IMAGE_TAR' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/snapshot_common.sh
source "$(dirname "$0")/../lib/snapshot_common.sh"
snapshot_load "$1" "$2"
image_tar=$3
commit=$(jq -er '.v5_commit' "$snapshot_config")
repository_url=$(jq -er '.repository_url.value' "$snapshot_out/foundation-outputs.json")
registry=${repository_url%%/*}
repository=${repository_url#*/}
[[ $(aws ecr describe-repositories --region "$snapshot_region" --repository-names "$repository" \
  --query 'repositories[0].imageTagMutability' --output text) == IMMUTABLE ]] || { echo 'ECR repository must be immutable' >&2; exit 1; }

docker load --input "$image_tar"
local_tag=snapshot-service:build
[[ $(docker image inspect "$local_tag" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}') == "$commit" ]] ||
  { echo 'Loaded image was not built from the v5 commit' >&2; exit 1; }
config_digest=$(bash "$snapshot_root/deployer/bash/shared/image_config_digest.sh" "$local_tag")

tag="v5-$commit-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
aws ecr get-login-password --region "$snapshot_region" | docker login --username AWS --password-stdin "$registry"
docker tag "$local_tag" "$repository_url:$tag"
docker push "$repository_url:$tag"
image=$(aws ecr batch-get-image --region "$snapshot_region" --repository-name "$repository" \
  --image-ids "imageTag=$tag" --output json)
digest=$(jq -er '.images[0].imageId.imageDigest' <<< "$image")
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "Invalid image digest: $digest" >&2; exit 1; }
[[ $(jq -er '.images[0].imageManifest | fromjson | .config.digest' <<< "$image") == "$config_digest" ]] ||
  { echo 'Published image differs from the loaded image' >&2; exit 1; }
jq -n --arg sourceCommit "$commit" --arg repository "$repository_url" --arg tag "$tag" --arg digest "$digest" \
  '{sourceCommit:$sourceCommit,repository:$repository,tag:$tag,digest:$digest,image:"\($repository)@\($digest)"}' \
  > "$snapshot_out/snapshot-image.json"
