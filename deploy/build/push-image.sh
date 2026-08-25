#!/usr/bin/env bash
# Push one locally built image to ECR under its content tag. The build layer builds (oxide build);
# this only moves bits, so a deploy carries no docker build on its critical path. ECR tags are
# immutable and content-addressed here, so an existing remote tag means the bits are already there;
# FORCE=true re-pushes under a fresh timestamped tag to force downstream restages.
# Emits a single JSON result line: {"image":"<uri>:<tag>"}.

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
    TAG="${TAG}-f$(date +%s)"
    oxide::log "  ${repo}:${TAG%-f*} already in ECR; --force re-pushes under fresh tag ${TAG}."
  else
    oxide::log "  ${repo}:${TAG} already in ECR; skipping push."
    jq -nc --arg image "${REMOTE_URI}:${TAG}" '{image:$image}'
    exit 0
  fi
fi

docker image inspect "$LOCAL_IMAGE" >/dev/null 2>&1 \
  || oxide::die "image ${LOCAL_IMAGE} is neither in ECR nor built locally — run 'oxide build --remote --env <e>' (or build here: 'oxide build --images-only')."

docker tag "$LOCAL_IMAGE" "${REMOTE_URI}:${TAG}"
oxide::log "== Push ${REMOTE_URI}:${TAG} =="
oxide::with_retry oxide::ecr_login "$REMOTE_URI"
oxide::with_retry docker push "${REMOTE_URI}:${TAG}"

jq -nc --arg image "${REMOTE_URI}:${TAG}" '{image:$image}'
