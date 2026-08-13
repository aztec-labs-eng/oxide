#!/usr/bin/env bash
#
# Builds and pushes the deployment env's off-chain service images, and reports what it pushed. Split
# from the staging that consumes them because the gateway function is Terraform's, and Terraform needs
# the image URI before it can converge — the same shape as fleet-stage.sh, which measures artifacts
# for `infra/version`.
#
# resolver-service is one image serving both halves: OXIDE_RESOLVER_MODE picks the EC2 watcher or the
# Lambda gateway, so the two can never skew.
#
# Emits one JSON line on stdout; diagnostics go to stderr:
#
#   {"tag":"…","accountImage":"…","resolverImage":"…"}
#
# `accountImage` is empty when STAGE_ACCOUNT=false. Inputs:
#   DEPLOYMENT_ENV_NAME                        env name (default dev)
#   STAGE_ACCOUNT                   "false" skips account-service entirely (default true)
#   ACCOUNT_SERVICE_URI RESOLVER_SERVICE_URI   ECR repo URIs (account only when staged)
#   FORCE                           "true" rebuilds + re-pushes under a fresh tag

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
STAGE_ACCOUNT="${STAGE_ACCOUNT:-true}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

[ -n "${RESOLVER_SERVICE_URI:-}" ] || oxide::die "service-images-stage: missing required env RESOLVER_SERVICE_URI."
if [ "$STAGE_ACCOUNT" = true ]; then
  [ -n "${ACCOUNT_SERVICE_URI:-}" ] || oxide::die "service-images-stage: missing required env ACCOUNT_SERVICE_URI."
fi
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

# Tag by env + commit. Same inputs ⇒ same tag ⇒ reuse (the build is deterministic). FORCE pushes under
# a fresh tag rather than failing on the immutable-tag overwrite.
TAG="${DEPLOYMENT_ENV_NAME}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
if [ "$FORCE" = true ]; then
  present=false
  oxide::ecr_tag_exists "${RESOLVER_SERVICE_URI##*/}" "$TAG" && present=true
  if [ "$STAGE_ACCOUNT" = true ] && oxide::ecr_tag_exists "${ACCOUNT_SERVICE_URI##*/}" "$TAG"; then present=true; fi
  if [ "$present" = true ]; then
    TAG="${TAG}-$(date +%s)"
    oxide::log "At least one service image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
  fi
fi

# Source-epoch stamps deterministic mtimes so two builds of the same commit match.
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
