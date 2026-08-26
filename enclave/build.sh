#!/usr/bin/env bash
# Build the oxide-tee enclave EIF and capture its measurements.
# Run from any directory; resolves the repo root from the script location.
#
# --base-only builds just the source-only runtime-base stage into the buildx cache and exits.
# It needs no portal context, so `oxide build` runs it before any contracts exist; the full
# deploy-time build then cache-hits stages 1–3 and only computes the trailing portal layers.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
IMAGE_TAG="oxide-tee-enclave:latest"
EIF_PATH="${SCRIPT_DIR}/oxide-tee.eif"
MEASUREMENTS_PATH="${SCRIPT_DIR}/measurements.json"

BASE_ONLY=false
[ "${1:-}" != "--base-only" ] || BASE_ONLY=true

if [ "$BASE_ONLY" = false ]; then
  # Portal context is baked into PCR0 — must be supplied via env, no defaults.
  # Names match scripts/.env so the operator can `source scripts/.env` and run this directly.
  : "${PORTAL_ADDRESS:?PORTAL_ADDRESS is required (e.g. 0xabc...)}"
  : "${L1_CHAIN_ID:?L1_CHAIN_ID is required (e.g. 11155111)}"
  : "${L2_TOKEN_ADDRESS:?L2_TOKEN_ADDRESS is required (AztecAddress hex)}"
  : "${ROLLUP_VERSION:?ROLLUP_VERSION is required}"
fi

# The exporter rewrites build-layer file mtimes to SOURCE_DATE_EPOCH (rewrite-timestamp below).
# The rewrite only clamps timestamps newer than the epoch, so any epoch > 0 preserves
# checkout-specific mtimes on context files edited before their commit; 0 clamps everything and
# makes the image (and PCR0) independent of the machine that built it.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-0}"

# rewrite-timestamp needs a docker-container builder: the default docker driver silently skips
# the rewrite when layers come from the daemon's cache.
BUILDER_NAME="${OXIDE_BUILDX_BUILDER:-oxide-tee-builder}"
docker buildx inspect "${BUILDER_NAME}" >/dev/null 2>&1 \
    || docker buildx create --name "${BUILDER_NAME}" --driver docker-container >/dev/null

CACHE_FROM_ARGS=()
[ -z "${OXIDE_TEE_CACHE_FROM:-}" ] \
  || CACHE_FROM_ARGS=(--cache-from "type=registry,ref=${OXIDE_TEE_CACHE_FROM}")
CACHE_TO_ARGS=()
[ -z "${OXIDE_TEE_CACHE_TO:-}" ] \
  || CACHE_TO_ARGS=(--cache-to "type=registry,ref=${OXIDE_TEE_CACHE_TO},mode=max,image-manifest=true,oci-mediatypes=true")

if [ "$BASE_ONLY" = true ]; then
  # No -t and no --output: the result only has to land in the builder's cache. SOURCE_DATE_EPOCH
  # must match the full build's value or the cache keys diverge and the pre-warm buys nothing.
  echo "Building oxide-tee runtime-base into the buildx cache (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})"
  docker buildx build \
      --builder "${BUILDER_NAME}" \
      --platform "${OXIDE_IMAGE_PLATFORM:-linux/amd64}" \
      --secret "id=github_packages_token,env=GITHUB_PACKAGES_TOKEN" \
      --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
      --provenance=false --sbom=false \
      ${CACHE_FROM_ARGS[@]+"${CACHE_FROM_ARGS[@]}"} \
      ${CACHE_TO_ARGS[@]+"${CACHE_TO_ARGS[@]}"} \
      --target runtime-base \
      -f "${SCRIPT_DIR}/Dockerfile" \
      "${REPO_ROOT}"
  echo "runtime-base cached."
  exit 0
fi

echo "Building oxide-tee Docker image (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})"
echo "  portal: l1Portal=${PORTAL_ADDRESS} l1ChainId=${L1_CHAIN_ID}"
echo "  portal: l2Portal=${L2_TOKEN_ADDRESS} rollupVersion=${ROLLUP_VERSION}"
# Build-args listed in stable alphabetical order — a different order can affect
# layer-cache lookup hashes on some buildkit versions, surfacing as spurious
# "non-reproducible" diffs even when the underlying inputs are identical.
docker buildx build \
    --builder "${BUILDER_NAME}" \
    --platform "${OXIDE_IMAGE_PLATFORM:-linux/amd64}" \
    --secret "id=github_packages_token,env=GITHUB_PACKAGES_TOKEN" \
    --build-arg "L1_CHAIN_ID=${L1_CHAIN_ID}" \
    --build-arg "L2_TOKEN_ADDRESS=${L2_TOKEN_ADDRESS}" \
    --build-arg "PORTAL_ADDRESS=${PORTAL_ADDRESS}" \
    --build-arg "ROLLUP_VERSION=${ROLLUP_VERSION}" \
    --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    --provenance=false --sbom=false \
    ${CACHE_FROM_ARGS[@]+"${CACHE_FROM_ARGS[@]}"} \
    --output "type=docker,rewrite-timestamp=true" \
    -t "${IMAGE_TAG}" \
    -f "${SCRIPT_DIR}/Dockerfile" \
    "${REPO_ROOT}"

# Record the resolved image ID + image digest for the reproducibility test.
IMAGE_DIGEST=$(docker image inspect "${IMAGE_TAG}" --format '{{.Id}}')
echo "Image ID: ${IMAGE_DIGEST}"
echo "${IMAGE_DIGEST}" > "${SCRIPT_DIR}/image.id"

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
