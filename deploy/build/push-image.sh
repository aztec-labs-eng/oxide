#!/usr/bin/env bash
# Push one locally built image to ECR under its content tag. The build layer builds (oxide build);
# this only moves bits, so a deploy carries no docker build on its critical path. ECR tags are
# immutable and content-addressed here, so an existing remote tag means the bits are already there;
# FORCE=true re-pushes under a fresh timestamped tag to force downstream restages.
# Emits a single JSON result line: {"image":"<uri>:<tag>","digest":"sha256:..."}.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

for var in LOCAL_IMAGE REMOTE_URI TAG; do
  [ -n "${!var:-}" ] || oxide::die "push-image: missing required env ${var}."
done
FORCE="${FORCE:-false}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""
for t in aws docker jq; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

repo="${REMOTE_URI##*/}"
if oxide::ecr_tag_exists "$repo" "$TAG"; then
  if [ "$FORCE" = true ]; then
    SOURCE_TAG="$TAG"
    TAG="${TAG}-f$(date +%s)-$$-${RANDOM}"
    oxide::log "  ${repo}:${SOURCE_TAG} already in ECR; --force copies its digest to fresh tag ${TAG}."
    IMAGE_MANIFEST="$(aws ecr batch-get-image \
      --repository-name "$repo" \
      --image-ids "imageTag=${SOURCE_TAG}" \
      --query 'images[0].imageManifest' \
      --output text)"
    [ -n "$IMAGE_MANIFEST" ] && [ "$IMAGE_MANIFEST" != "None" ] \
      || oxide::die "ECR returned no manifest for ${repo}:${SOURCE_TAG}."
    oxide::with_retry aws ecr put-image \
      --repository-name "$repo" \
      --image-tag "$TAG" \
      --image-manifest "$IMAGE_MANIFEST" >/dev/null
  else
    oxide::log "  ${repo}:${TAG} already in ECR; skipping push."
  fi
fi

if ! oxide::ecr_tag_exists "$repo" "$TAG"; then
  docker image inspect "$LOCAL_IMAGE" >/dev/null 2>&1 \
    || oxide::die "image ${LOCAL_IMAGE} is neither in ECR nor built locally — run 'oxide build --remote --env <e>' (or build here: 'oxide build --images-only')."

  docker tag "$LOCAL_IMAGE" "${REMOTE_URI}:${TAG}"
  oxide::log "== Push ${REMOTE_URI}:${TAG} =="
  oxide::with_retry oxide::ecr_login "$REMOTE_URI"
  oxide::with_retry docker push "${REMOTE_URI}:${TAG}"
fi

DIGEST="$(aws ecr describe-images \
  --repository-name "$repo" \
  --image-ids "imageTag=${TAG}" \
  --query 'imageDetails[0].imageDigest' \
  --output text)"
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || oxide::die "ECR returned invalid digest '${DIGEST}' for ${repo}:${TAG}."
jq -nc --arg image "${REMOTE_URI}:${TAG}" --arg digest "$DIGEST" '{image:$image,digest:$digest}'
