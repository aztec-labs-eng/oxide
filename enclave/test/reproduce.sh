#!/usr/bin/env bash
# Asserts that two consecutive COLD enclave builds against the same source produce the same
# PCR0. Each build runs with FRESH_BUILD=1, which prunes the buildx cache first: without
# that, build B is a full cache hit of build A and the comparison proves nothing about
# determinism (the cache replays A's layers byte for byte).
#
# What we diff:
#   1. Docker image ID (`docker image inspect --format '{{.Id}}'`), a cheap first-line
#      check. Drifts when *any* layer changes. Caveat: on containerd-store daemons the ID
#      is a manifest digest and can differ spuriously; PCR0 is the authoritative check.
#   2. PCR0, the value the L1 allow-list pins, read from measurements.json of both builds.
#      build.sh always assembles the EIF through the pinned nitro-builder container, so
#      this runs on any host with Docker, including plain CI runners. EIF *bytes* are
#      expected to differ across runs: nitro-cli stamps wall-clock BuildTime into the
#      EIF's unmeasured metadata section, so byte-equality of the EIF is not a meaningful
#      target; PCR0 equality is.
#
# Usage:
#   cd enclave && ./test/reproduce.sh
#
# Environment: same set as enclave/build.sh (PORTAL_ADDRESS, L1_CHAIN_ID,
# L2_TOKEN_ADDRESS, ROLLUP_VERSION). The script seeds placeholders if any are
# missing so it can run as a smoke test on a fresh clone — the placeholders
# produce a runnable image but not a real production EIF.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENCLAVE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Placeholders are valid-shaped but not a real portal context. They DO NOT produce
# a deployable EIF; they only let the equality check run in isolation. A real
# deploy bakes the actual portal context (portal, chain id, L2 token, rollup
# version) into the image at the 03-enclave step.
export PORTAL_ADDRESS="${PORTAL_ADDRESS:-0x0000000000000000000000000000000000000000}"
export L1_CHAIN_ID="${L1_CHAIN_ID:-11155111}"
export L2_TOKEN_ADDRESS="${L2_TOKEN_ADDRESS:-0x0000000000000000000000000000000000000000000000000000000000000000}"
export ROLLUP_VERSION="${ROLLUP_VERSION:-0}"

# SOURCE_DATE_EPOCH is left to build.sh's default (0): the exporter clamps every build-layer
# mtime to it, so builds agree regardless of when — or from which checkout — they run.

# Cold builds: see the header comment. This is what makes the test honest.
export FRESH_BUILD=1

EIF_PATH="${ENCLAVE_DIR}/oxide-tee.eif"
MEASUREMENTS_PATH="${ENCLAVE_DIR}/measurements.json"
IMAGE_ID_PATH="${ENCLAVE_DIR}/image.id"

run_build() {
  local label="$1"
  echo "── build $label ──"
  # Wipe artifacts that would otherwise be reused by accident.
  rm -f "${EIF_PATH}" "${MEASUREMENTS_PATH}" "${IMAGE_ID_PATH}"
  (cd "${ENCLAVE_DIR}" && ./build.sh)
  cp "${IMAGE_ID_PATH}" "${ENCLAVE_DIR}/image.id.${label}"
  cp "${MEASUREMENTS_PATH}" "${ENCLAVE_DIR}/measurements.json.${label}"
}

run_build a
run_build b

ID_A="$(cat "${ENCLAVE_DIR}/image.id.a")"
ID_B="$(cat "${ENCLAVE_DIR}/image.id.b")"
echo
echo "Image ID A: ${ID_A}"
echo "Image ID B: ${ID_B}"
if [ "${ID_A}" != "${ID_B}" ]; then
  echo "::error::Docker image ID drifted between builds — image is not reproducible."
  echo "Common culprits: apt mirror snapshot change, build-arg order, locale/TZ, provenance attestations."
  exit 1
fi

PCR0_A="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json.a")"
PCR0_B="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json.b")"
echo "PCR0 A: ${PCR0_A}"
echo "PCR0 B: ${PCR0_B}"
if [ -z "${PCR0_A}" ] || [ "${PCR0_A}" = null ]; then
  echo "::error::measurements.json is missing PCR0."
  exit 1
fi
if [ "${PCR0_A}" != "${PCR0_B}" ]; then
  echo "::error::PCR0 drifted between builds."
  exit 1
fi

echo
echo "── reproducible ──"
