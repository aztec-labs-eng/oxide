#!/usr/bin/env bash
# Build the oxide-tee enclave EIF and capture its measurements.
# Run from any directory; resolves the repo root from the script location.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
IMAGE_TAG="oxide-tee-enclave:latest"
EIF_PATH="${SCRIPT_DIR}/oxide-tee.eif"
MEASUREMENTS_PATH="${SCRIPT_DIR}/measurements.json"

# Bridge context is baked into PCR0 — must be supplied via env, no defaults.
# Names match scripts/.env so the operator can `source scripts/.env` and run this directly.
: "${PORTAL_ADDRESS:?PORTAL_ADDRESS is required (e.g. 0xabc...)}"
: "${L1_CHAIN_ID:?L1_CHAIN_ID is required (e.g. 11155111)}"
: "${L2_TOKEN_ADDRESS:?L2_TOKEN_ADDRESS is required (AztecAddress hex)}"
: "${ROLLUP_VERSION:?ROLLUP_VERSION is required}"

# Source hash to bust Docker layer cache only when enclave-relevant files change.
# Bridge context fields are intentionally folded in so a different bridge gets a different
# layer hash even if the source is identical.
SOURCE_HASH=$(
    {
        find \
            "${REPO_ROOT}/yarn-project/tee/src" \
            "${REPO_ROOT}/yarn-project/tee-enclave/src" \
            "${REPO_ROOT}/enclave" \
            -type f \
            \( -name '*.ts' -o -name '*.c' -o -name '*.sh' -o -name 'Dockerfile' -o -name 'package.json' \) \
            | sort \
            | xargs sha256sum
        echo "bridge=${PORTAL_ADDRESS}/${L1_CHAIN_ID}/${L2_TOKEN_ADDRESS}/${ROLLUP_VERSION}"
    } | sha256sum | cut -d' ' -f1
)

echo "Building oxide-tee Docker image (SOURCE_HASH=${SOURCE_HASH})"
echo "  bridge: l1Portal=${PORTAL_ADDRESS} l1ChainId=${L1_CHAIN_ID}"
echo "  bridge: l2Bridge=${L2_TOKEN_ADDRESS} rollupVersion=${ROLLUP_VERSION}"
docker build \
    --build-arg "SOURCE_HASH=${SOURCE_HASH}" \
    --build-arg "PORTAL_ADDRESS=${PORTAL_ADDRESS}" \
    --build-arg "L1_CHAIN_ID=${L1_CHAIN_ID}" \
    --build-arg "L2_TOKEN_ADDRESS=${L2_TOKEN_ADDRESS}" \
    --build-arg "ROLLUP_VERSION=${ROLLUP_VERSION}" \
    -t "${IMAGE_TAG}" \
    -f "${SCRIPT_DIR}/Dockerfile" \
    "${REPO_ROOT}"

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
