#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

[ -n "${ENV_NAME:-}" ] || oxide::die "service-images: ENV_NAME is not set — the deploy orchestrator exports it."
FORCE="${FORCE:-false}"
STAGE_ACCOUNT="${STAGE_ACCOUNT:-true}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

[ -n "${RESOLVER_SERVICE_URI:-}" ] || oxide::die "service-images: missing required env RESOLVER_SERVICE_URI."
if [ "$STAGE_ACCOUNT" = true ]; then
  [ -n "${ACCOUNT_SERVICE_URI:-}" ] || oxide::die "service-images: missing required env ACCOUNT_SERVICE_URI."
fi
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

TAG="${ENV_NAME}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
if [ "$FORCE" = true ]; then
  present=false
  oxide::ecr_tag_exists "${RESOLVER_SERVICE_URI##*/}" "$TAG" && present=true
  if [ "$STAGE_ACCOUNT" = true ] && oxide::ecr_tag_exists "${ACCOUNT_SERVICE_URI##*/}" "$TAG"; then present=true; fi
  if [ "$present" = true ]; then
    TAG="${TAG}-$(date +%s)"
    oxide::log "At least one service image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
  fi
fi

SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

ACCOUNT_IMAGE=""
if [ "$STAGE_ACCOUNT" = true ]; then
  oxide::build_and_push "${REPO_ROOT}/yarn-project/account-service/Dockerfile" \
    "$ACCOUNT_SERVICE_URI" "$TAG" "$REPO_ROOT"
  ACCOUNT_IMAGE="${ACCOUNT_SERVICE_URI}:${TAG}"
fi

oxide::build_and_push "${REPO_ROOT}/yarn-project/resolver-service/Dockerfile" \
  "$RESOLVER_SERVICE_URI" "$TAG" "$REPO_ROOT"
RESOLVER_IMAGE="${RESOLVER_SERVICE_URI}:${TAG}"

jq -nc \
  --arg tag "$TAG" \
  --arg accountImage "$ACCOUNT_IMAGE" \
  --arg resolverImage "$RESOLVER_IMAGE" \
  '{tag:$tag, accountImage:$accountImage, resolverImage:$resolverImage}'
