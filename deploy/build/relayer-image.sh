#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

[ -n "${ENV_NAME:-}" ] || oxide::die "relayer-image: ENV_NAME is not set — the deploy orchestrator exports it."
FORCE="${FORCE:-false}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

for var in VERSION RELAYER_SERVICE_URI; do
  [ -n "${!var:-}" ] || oxide::die "relayer-image: missing required env ${var}."
done
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

for artifact in \
  noir-projects/frozen_notes_refund/target/frozen_notes_refund.json \
  noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json \
  noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json; do
  [ -f "${REPO_ROOT}/${artifact}" ] || oxide::die "relayer image requires ${artifact}; run deploy/build/repo.sh first."
done

TAG="${ENV_NAME}-${VERSION}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
if [ "$FORCE" = true ] && oxide::ecr_tag_exists "${RELAYER_SERVICE_URI##*/}" "$TAG"; then
  TAG="${TAG}-$(date +%s)"
  oxide::log "Relayer image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
fi

SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

oxide::build_and_push "${REPO_ROOT}/yarn-project/oxide-relayer/Dockerfile" \
  "$RELAYER_SERVICE_URI" "$TAG" "$REPO_ROOT"

jq -nc --arg tag "$TAG" --arg relayerImage "${RELAYER_SERVICE_URI}:${TAG}" \
  '{tag:$tag, relayerImage:$relayerImage}'
