#!/usr/bin/env bash
# Build the oxide-tee enclave EIF and capture its measurements.
# Run from any directory; resolves the repo root from the script location.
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

# Source hash to bust Docker layer cache only when enclave-relevant files change.
# Portal context fields are intentionally folded in so a different portal gets a different
# layer hash even if the source is identical.
SOURCE_HASH=$(
    {
        find \
            "${REPO_ROOT}/yarn-project/oxide-lib/src" \
            "${REPO_ROOT}/yarn-project/tee-enclave/src" \
            "${REPO_ROOT}/enclave" \
            -type f \
            -not -path "${REPO_ROOT}/enclave/nsm-attest/target/*" \
            \( -name '*.ts' -o -name '*.rs' -o -name '*.sh' -o -name 'Dockerfile' -o -name 'package.json' \
               -o -name 'Cargo.toml' -o -name 'Cargo.lock' -o -name 'rust-toolchain.toml' \) \
            | sort \
            | xargs sha256sum
        echo "portal=${PORTAL_ADDRESS}/${L1_CHAIN_ID}/${L2_TOKEN_ADDRESS}/${ROLLUP_VERSION}"
    } | sha256sum | cut -d' ' -f1
)

# SOURCE_DATE_EPOCH stamps deterministic mtimes inside the image. Default to the
# HEAD commit's timestamp when inside a git checkout; fall back to 0 otherwise, so
# two builds of the same commit produce byte-identical images.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "${REPO_ROOT}" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"

echo "Building oxide-tee Docker image (SOURCE_HASH=${SOURCE_HASH}, SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})"
echo "  portal: l1Portal=${PORTAL_ADDRESS} l1ChainId=${L1_CHAIN_ID}"
echo "  portal: l2Portal=${L2_TOKEN_ADDRESS} rollupVersion=${ROLLUP_VERSION}"
# BUILD_NO_CACHE=true forces every layer to re-execute. test/reproduce.sh sets it: two consecutive
# builds otherwise resolve to the same cached layers and match whatever the build actually does.
NO_CACHE=""
if [ "${BUILD_NO_CACHE:-false}" = true ]; then
    NO_CACHE="--no-cache"
fi

# Build-args listed in stable alphabetical order — a different order can affect
# layer-cache lookup hashes on some buildkit versions, surfacing as spurious
# "non-reproducible" diffs even when the underlying inputs are identical.
#
# --platform: the base pins are multi-arch indexes, so a digest alone resolves to the builder's own
# architecture. The Nitro host is x86_64, and a different architecture is a different PCR0.
# shellcheck disable=SC2086 # NO_CACHE is one literal flag or empty; word splitting is the point.
docker build ${NO_CACHE} \
    --platform linux/amd64 \
    --build-arg "L1_CHAIN_ID=${L1_CHAIN_ID}" \
    --build-arg "L2_TOKEN_ADDRESS=${L2_TOKEN_ADDRESS}" \
    --build-arg "PORTAL_ADDRESS=${PORTAL_ADDRESS}" \
    --build-arg "ROLLUP_VERSION=${ROLLUP_VERSION}" \
    --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    --build-arg "SOURCE_HASH=${SOURCE_HASH}" \
    -t "${IMAGE_TAG}" \
    -f "${SCRIPT_DIR}/Dockerfile" \
    "${REPO_ROOT}"

# Record the resolved image ID + image digest for the reproducibility test.
IMAGE_DIGEST=$(docker image inspect "${IMAGE_TAG}" --format '{{.Id}}')
echo "Image ID: ${IMAGE_DIGEST}"
echo "${IMAGE_DIGEST}" > "${SCRIPT_DIR}/image.id"

# The inputs that determine this image, hence PCR0. The deploy publishes these so a later rebuild —
# host replacement, env re-homing, DR — can be checked against the measurement the portal already
# approved, rather than discovered by building and hoping. Hand-rolled JSON: this script must run on a
# bare Nitro host, where jq is not guaranteed.
cat > "${SCRIPT_DIR}/build-provenance.json" <<EOF
{
  "sourceHash": "${SOURCE_HASH}",
  "sourceDateEpoch": "${SOURCE_DATE_EPOCH}",
  "imageId": "${IMAGE_DIGEST}"
}
EOF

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
