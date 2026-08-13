#!/usr/bin/env bash
# Build the oxide-tee enclave EIF and capture its measurements.
# Run from any directory; resolves the repo root from the script location.
# Needs only the Docker daemon: the EIF is assembled by nitro-cli inside the pinned
# nitro-builder container (build-enclave talks to the daemon, not Nitro hardware).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
IMAGE_TAG="oxide-tee-enclave:latest"
EIF_PATH="${SCRIPT_DIR}/oxide-tee.eif"
MEASUREMENTS_PATH="${SCRIPT_DIR}/measurements.json"

# Portal context is baked into PCR0 — must be supplied via env, no defaults.
# Names match scripts/.env so the operator can `source scripts/.env` and run this directly.
: "${PORTAL_ADDRESS:?PORTAL_ADDRESS is required (e.g. 0xabc...)}"
: "${L1_CHAIN_ID:?L1_CHAIN_ID is required (e.g. 11155111)}"
: "${L2_TOKEN_ADDRESS:?L2_TOKEN_ADDRESS is required (AztecAddress hex)}"
: "${ROLLUP_VERSION:?ROLLUP_VERSION is required}"

# The exporter rewrites build-layer file mtimes to SOURCE_DATE_EPOCH (rewrite-timestamp below).
# The rewrite only clamps timestamps newer than the epoch, so any epoch > 0 preserves
# checkout-specific mtimes on context files edited before their commit; 0 clamps everything and
# makes the image (and PCR0) independent of the machine that built it.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-0}"

# rewrite-timestamp needs a docker-container builder: the default docker driver silently skips
# the rewrite when layers come from the daemon's cache. The buildkit image is pinned by digest
# because the exporter's layer generation is version-dependent, which makes buildkit itself a
# PCR0 input. The builder name embeds the digest so a rotated pin creates a fresh builder
# instead of silently reusing one that still runs the old buildkit.
BUILDKIT_IMAGE="moby/buildkit:v0.32.2@sha256:28a898719c18a33f4e8000685287fa36fd0dd9560c6440227d3a732d79bb41d8"
BUILDER_NAME="oxide-tee-builder-$(printf '%s' "${BUILDKIT_IMAGE##*sha256:}" | cut -c1-12)"
docker buildx inspect "${BUILDER_NAME}" >/dev/null 2>&1 \
    || docker buildx create --name "${BUILDER_NAME}" --driver docker-container \
        --driver-opt "image=${BUILDKIT_IMAGE}" >/dev/null

# FRESH_BUILD=1 drops the builder's cache first so the build exercises the full pipeline.
# reproduce.sh sets this: a warm-cache rebuild replays the previous build's layers and would
# "reproduce" trivially without proving anything about determinism.
if [ "${FRESH_BUILD:-0}" = "1" ]; then
    echo "FRESH_BUILD=1: pruning builder cache"
    docker buildx prune --builder "${BUILDER_NAME}" -af >/dev/null
fi

echo "Building oxide-tee Docker image (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})"
echo "  portal: l1Portal=${PORTAL_ADDRESS} l1ChainId=${L1_CHAIN_ID}"
echo "  portal: l2Portal=${L2_TOKEN_ADDRESS} rollupVersion=${ROLLUP_VERSION}"
# Build-args listed in stable alphabetical order — a different order can affect
# layer-cache lookup hashes on some buildkit versions, surfacing as spurious
# "non-reproducible" diffs even when the underlying inputs are identical.
#
# --platform linux/amd64: PCR0 is architecture-specific and the base-image digests are
# manifest-list digests, so an unpinned platform resolves per-host and an arm64 builder
# would measure a different PCR0 from the same source.
# --provenance=false: the default provenance attestation embeds wall-clock timestamps,
# which changes the image identity on containerd-store daemons between identical builds.
docker buildx build \
    --builder "${BUILDER_NAME}" \
    --platform linux/amd64 \
    --provenance=false \
    --build-arg "L1_CHAIN_ID=${L1_CHAIN_ID}" \
    --build-arg "L2_TOKEN_ADDRESS=${L2_TOKEN_ADDRESS}" \
    --build-arg "PORTAL_ADDRESS=${PORTAL_ADDRESS}" \
    --build-arg "ROLLUP_VERSION=${ROLLUP_VERSION}" \
    --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    --output "type=docker,rewrite-timestamp=true" \
    -t "${IMAGE_TAG}" \
    -f "${SCRIPT_DIR}/Dockerfile" \
    "${REPO_ROOT}"

# Record the resolved image ID + image digest for the reproducibility test. Note: on daemons
# with the containerd image store, `.Id` is a manifest digest rather than the config digest;
# PCR0 equality below is the authoritative check, the image ID is a cheap first-line diff.
IMAGE_DIGEST=$(docker image inspect "${IMAGE_TAG}" --format '{{.Id}}')
echo "Image ID: ${IMAGE_DIGEST}"
echo "${IMAGE_DIGEST}" > "${SCRIPT_DIR}/image.id"

# ---------- EIF assembly (nitro-cli in Docker) ----------
# Always runs through the pinned nitro-builder container, never a host nitro-cli: nitro-cli
# bundles its own kernel, initramfs, and init into the EIF sections PCR0 measures, so an
# unpinned host version would be an invisible PCR0 input.
echo "Building EIF (nitro-cli in Docker)"
docker build -q -f "${SCRIPT_DIR}/nitro-builder.Dockerfile" -t oxide-nitro-builder "${SCRIPT_DIR}" >/dev/null
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
docker run --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${WORK}":/out \
    oxide-nitro-builder build-enclave \
    --docker-uri "${IMAGE_TAG}" \
    --output-file /out/oxide-tee.eif \
    | tee "${MEASUREMENTS_PATH}"
cp "${WORK}/oxide-tee.eif" "${EIF_PATH}"

echo
echo "EIF:           ${EIF_PATH}"
echo "Measurements:  ${MEASUREMENTS_PATH}"
echo
echo "Publish PCR0/1/2 from ${MEASUREMENTS_PATH} so users can verify the attestation."
