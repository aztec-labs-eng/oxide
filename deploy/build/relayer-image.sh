#!/usr/bin/env bash
#
# Builds and pushes the version's relayer image, and reports what it pushed. Split from the staging
# that consumes it for the same reason as build/service-images.sh: a build and an install run on
# different schedules and fail for different reasons, and the caller wants the URI back either way.
#
# Tagged by env + version + commit, not env + commit — relayers for two versions run side by side
# during a migration, each against its own env-manifest entry.
#
# Emits one JSON line on stdout; diagnostics go to stderr:
#
#   {"tag":"…","relayerImage":"…"}
#
# Inputs:
#   ENV_NAME                env name (default dev)
#   VERSION                 the per-version slot id (e.g. v4)
#   RELAYER_SERVICE_URI     ECR repo URI for the relayer image
#   FORCE                   "true" rebuilds + re-pushes under a fresh tag

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

ENV_NAME="${ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

for var in VERSION RELAYER_SERVICE_URI; do
  [ -n "${!var:-}" ] || oxide::die "relayer-image: missing required env ${var}."
done
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

# The image bundles the refund circuits, which are built by the repo build, not by this Dockerfile.
for artifact in \
  noir-projects/frozen_notes_refund/target/frozen_notes_refund.json \
  noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json \
  noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json; do
  [ -f "${REPO_ROOT}/${artifact}" ] || oxide::die "relayer image requires ${artifact}; run deploy/build/repo.sh first."
done

# Same inputs ⇒ same tag ⇒ reuse (the build is deterministic). FORCE pushes under a fresh tag rather
# than failing on the immutable-tag overwrite.
TAG="${ENV_NAME}-${VERSION}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
if [ "$FORCE" = true ] && oxide::ecr_tag_exists "${RELAYER_SERVICE_URI##*/}" "$TAG"; then
  TAG="${TAG}-$(date +%s)"
  oxide::log "Relayer image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
fi

# Source-epoch stamps deterministic mtimes so two builds of the same commit match.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

oxide::build_and_push "${REPO_ROOT}/yarn-project/oxide-relayer/Dockerfile" \
  "$RELAYER_SERVICE_URI" "$TAG" "$REPO_ROOT"

jq -nc --arg tag "$TAG" --arg relayerImage "${RELAYER_SERVICE_URI}:${TAG}" \
  '{tag:$tag, relayerImage:$relayerImage}'
