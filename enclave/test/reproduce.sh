#!/usr/bin/env bash
# Asserts that two consecutive enclave builds against the same source produce
# byte-identical artifacts. A clean failure here is the long-pole signal that
# something in the Dockerfile, the apt mirror, or the workspace install picked up
# nondeterminism.
#
# What we diff:
#   1. Docker image ID (`docker image inspect --format '{{.Id}}'`) — the cheap
#      first-line check. Drifts when *any* layer changes, including the order
#      readdir hands back files inside a tar that ends up COPYed into a layer.
#   2. PCR0 — the value the L1 allow-list pins, read from measurements.json of
#      both builds. Skipped if nitro-cli isn't on PATH (i.e., ubuntu-latest
#      runners). EIF *bytes* are expected to differ across runs: nitro-cli
#      stamps wall-clock BuildTime into the EIF's unmeasured metadata section,
#      so byte-equality of the EIF is not a meaningful target — PCR0 equality is.
#
# Usage:
#   cd enclave && ./test/reproduce.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENCLAVE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# SOURCE_DATE_EPOCH is left to build.sh's default (0): the exporter clamps every build-layer
# mtime to it, so builds agree regardless of when — or from which checkout — they run.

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
  if [ -f "${MEASUREMENTS_PATH}" ]; then
    cp "${MEASUREMENTS_PATH}" "${ENCLAVE_DIR}/measurements.json.${label}"
  fi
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
  echo "Common culprits: apt mirror snapshot change, build-arg order, locale/TZ, readdir ordering inside COPY."
  exit 1
fi

if [ -f "${ENCLAVE_DIR}/measurements.json.a" ] && [ -f "${ENCLAVE_DIR}/measurements.json.b" ]; then
  PCR0_A="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json.a")"
  PCR0_B="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json.b")"
  echo "PCR0 A: ${PCR0_A}"
  echo "PCR0 B: ${PCR0_B}"
  if [ "${PCR0_A}" != "${PCR0_B}" ]; then
    echo "::error::PCR0 drifted between builds."
    exit 1
  fi
else
  echo "nitro-cli not available; skipped PCR0 diff. Docker image ID match is sufficient signal."
fi

echo
echo "── reproducible ──"
