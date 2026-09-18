#!/usr/bin/env bash
# Build the oxide-tee enclave EIF and capture its measurements.
# Run from any directory; resolves the repo root from the script location.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
IMAGE_TAG="${IMAGE_TAG:-oxide-tee-enclave:latest}"
EIF_PATH="${SCRIPT_DIR}/oxide-tee.eif"
MEASUREMENTS_PATH="${SCRIPT_DIR}/measurements.json"

# The exporter rewrites build-layer file mtimes to SOURCE_DATE_EPOCH (rewrite-timestamp below).
# The rewrite only clamps timestamps newer than the epoch, so any epoch > 0 preserves
# checkout-specific mtimes on context files edited before their commit.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-0}"

# rewrite-timestamp needs a docker-container builder: the default docker driver silently skips
# the rewrite when layers come from the daemon's cache.
BUILDER_NAME=oxide-tee-builder
docker buildx inspect "${BUILDER_NAME}" >/dev/null 2>&1 \
    || docker buildx create --name "${BUILDER_NAME}" --driver docker-container >/dev/null \
    || docker buildx inspect "${BUILDER_NAME}" >/dev/null

echo "Building oxide-tee Docker image (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})"
docker buildx build \
    --builder "${BUILDER_NAME}" \
    --platform linux/amd64 \
    --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    --output "type=docker,rewrite-timestamp=true" \
    -t "${IMAGE_TAG}" \
    -f "${SCRIPT_DIR}/Dockerfile" \
    "${REPO_ROOT}"

# Record the resolved image ID + image digest for the reproducibility test.
IMAGE_DIGEST=$(docker image inspect "${IMAGE_TAG}" --format '{{.Id}}')
echo "Image ID: ${IMAGE_DIGEST}"
echo "${IMAGE_DIGEST}" > "${SCRIPT_DIR}/image.id"

if [ "${SKIP_EIF_BUILD:-false}" = true ]; then
    exit 0
fi

if ! command -v nitro-cli >/dev/null 2>&1; then
    echo "nitro-cli not found — skipping EIF build. Run on a Nitro-capable host to produce ${EIF_PATH}."
    exit 0
fi

echo "Building EIF"
nitro-cli build-enclave \
    --docker-uri "${IMAGE_TAG}" \
    --output-file "${EIF_PATH}" \
    | tee "${MEASUREMENTS_PATH}"

echo
echo "EIF:           ${EIF_PATH}"
echo "Measurements:  ${MEASUREMENTS_PATH}"
echo
echo "Publish PCR0/1/2 from ${MEASUREMENTS_PATH} so users can verify the attestation."
