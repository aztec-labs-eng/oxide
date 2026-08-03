#!/usr/bin/env bash
# Asserts that two consecutive enclave builds against the same source measure the same PCR0, and that it
# matches test/expected-pcr0 when that is recorded.
#
# PCR0 is what the L1 allow-list pins, and it is the only artifact here that is reproducible. The Docker
# image ID carries layer mtimes and, under the containerd image store, a build-stamped provenance
# attestation; the EIF's bytes carry nitro-cli's wall-clock BuildTime in an unmeasured section. Both drift
# between builds that measure identically.
#
# BUILD_NO_CACHE is required: a cached second build reuses the first's layers and agrees whatever the
# Dockerfile does. Two builds on one machine catch nondeterminism within a build, not dependence on the
# build environment (locale, timezone, path, hostname) — expected-pcr0 is what spans machines.
#
# Usage:
#   cd enclave && ./test/reproduce.sh
#
# Environment: same set as enclave/build.sh (PORTAL_ADDRESS, L1_CHAIN_ID, L2_TOKEN_ADDRESS,
# ROLLUP_VERSION). Placeholders are seeded if any are missing so this runs on a fresh clone.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENCLAVE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Valid-shaped but not a real portal context, so this DOES NOT produce a deployable EIF. The context is
# baked into PCR0, so expected-pcr0 is only comparable against runs using these same placeholders.
export PORTAL_ADDRESS="${PORTAL_ADDRESS:-0x0000000000000000000000000000000000000000}"
export L1_CHAIN_ID="${L1_CHAIN_ID:-11155111}"
export L2_TOKEN_ADDRESS="${L2_TOKEN_ADDRESS:-0x0000000000000000000000000000000000000000000000000000000000000000}"
export ROLLUP_VERSION="${ROLLUP_VERSION:-0}"

# SOURCE_DATE_EPOCH is left to build.sh's default (0): the exporter clamps every build-layer mtime to
# it, so builds agree regardless of when — or from which checkout — they run.

export BUILD_NO_CACHE=true

run_build() {
  local label="$1"
  echo "── build ${label} ──"
  # Wipe artifacts that would otherwise be reused by accident.
  rm -rf "${ENCLAVE_DIR}/measure.${label}" "${ENCLAVE_DIR}/image.id"
  (cd "${ENCLAVE_DIR}" && ./build.sh)
  "${ENCLAVE_DIR}/measure.sh" "${ENCLAVE_DIR}/measure.${label}"
}

pcr_of() {
  jq -r ".Measurements.$2" "${ENCLAVE_DIR}/measure.$1/measurements.json"
}

run_build a
run_build b

PCR0_A="$(pcr_of a PCR0)"
PCR0_B="$(pcr_of b PCR0)"
echo
echo "PCR0 A: ${PCR0_A}"
echo "PCR0 B: ${PCR0_B}"
if [ -z "${PCR0_A}" ] || [ "${PCR0_A}" = null ]; then
  echo "::error::no PCR0 measured — build-enclave did not report one."
  exit 1
fi
if [ "${PCR0_A}" != "${PCR0_B}" ]; then
  echo "::error::PCR0 drifted between builds — the enclave image is not reproducible."
  echo "Common culprits: an unpinned package archive, file mtimes reaching the image (the exporter's"
  echo "rewrite-timestamp normalises them), readdir ordering inside a COPY, generated identifiers."
  # PCR1 is nitro-builder's kernel/init, PCR2 the application filesystem — which one moved says where.
  echo "PCR1 A: $(pcr_of a PCR1)"
  echo "PCR1 B: $(pcr_of b PCR1)"
  echo "PCR2 A: $(pcr_of a PCR2)"
  echo "PCR2 B: $(pcr_of b PCR2)"
  exit 1
fi

# A mismatch here is either a change you meant — record the new value in the same commit — or drift.
EXPECTED_PATH="${SCRIPT_DIR}/expected-pcr0"
EXPECTED="$(tr -d '[:space:]' < "${EXPECTED_PATH}" 2>/dev/null || true)"
if [ -z "${EXPECTED}" ]; then
  echo "::warning::${EXPECTED_PATH} is empty — nothing pins this build across time. Record: ${PCR0_A}"
elif [ "${PCR0_A}" != "${EXPECTED}" ]; then
  echo "::error::PCR0 ${PCR0_A} does not match the recorded ${EXPECTED}."
  exit 1
fi

echo
echo "── reproducible ──"
