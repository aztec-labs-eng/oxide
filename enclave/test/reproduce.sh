#!/usr/bin/env bash
# Asserts that two consecutive enclave builds against the same source produce
# byte-identical artifacts. A clean failure here is the long-pole signal that
# something in the Dockerfile, the apt mirror, or the workspace install picked up
# nondeterminism.
#
# Both builds run with BUILD_NO_CACHE=true, so every layer re-executes. A cached
# second build reproduces the first's image ID whatever the Dockerfile does, which
# would report every build as reproducible — including one whose `apt-get install`
# resolves different package versions, the drift this is here to catch.
#
# Two cold builds is the cost of the check meaning anything. They run on one machine
# in one environment, which catches nondeterminism within a build (ordering, in-build
# timestamps, generated identifiers); the recorded id below is what catches drift over
# time. Neither covers build-environment dependence — locale, timezone, path, hostname —
# which needs the two builds run under varied conditions; `reprotest` automates that.
#
# What we diff:
#   1. Docker image ID (`docker image inspect --format '{{.Id}}'`) — the cheap
#      first-line check. Drifts when *any* layer changes, including the order
#      readdir hands back files inside a tar that ends up COPYed into a layer.
#   2. EIF sha256 — the actual byte string `nitro-cli build-enclave` emits.
#      Skipped if nitro-cli isn't on PATH (i.e., ubuntu-latest runners), which
#      leaves the image ID as the only signal. A matching image ID is necessary
#      for a matching EIF, not sufficient: build-enclave also packages the
#      kernel/init blobs shipped in the aws-nitro-enclaves-cli RPM, and whether
#      it is itself deterministic given identical inputs is unverified.
#   3. PCR0 — same caveat as EIF. Read from measurements.json on the second
#      build to confirm the value is stable.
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
# a deployable EIF; they only let the byte-equality check run in isolation. A real
# deploy bakes the actual portal context (portal, chain id, L2 token, rollup
# version) into the image at the 03-enclave step.
export PORTAL_ADDRESS="${PORTAL_ADDRESS:-0x0000000000000000000000000000000000000000}"
export L1_CHAIN_ID="${L1_CHAIN_ID:-11155111}"
export L2_TOKEN_ADDRESS="${L2_TOKEN_ADDRESS:-0x0000000000000000000000000000000000000000000000000000000000000000}"
export ROLLUP_VERSION="${ROLLUP_VERSION:-0}"

# A constant, not the HEAD commit's timestamp: together with the fixed placeholders above it leaves
# the enclave's own source and dependencies as the only things the image id depends on, so the id is
# comparable across commits rather than changing with every one.
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-0}"

EIF_PATH="${ENCLAVE_DIR}/oxide-tee.eif"
MEASUREMENTS_PATH="${ENCLAVE_DIR}/measurements.json"
IMAGE_ID_PATH="${ENCLAVE_DIR}/image.id"

export BUILD_NO_CACHE=true

run_build() {
  local label="$1"
  echo "── build $label ──"
  # Wipe artifacts that would otherwise be reused by accident.
  rm -f "${EIF_PATH}" "${MEASUREMENTS_PATH}" "${IMAGE_ID_PATH}" "${ENCLAVE_DIR}/build-provenance.json"
  (cd "${ENCLAVE_DIR}" && ./build.sh)
  cp "${IMAGE_ID_PATH}" "${ENCLAVE_DIR}/image.id.${label}"
  if [ -f "${EIF_PATH}" ]; then
    sha256sum "${EIF_PATH}" | awk '{print $1}' > "${ENCLAVE_DIR}/eif.sha256.${label}"
  fi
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

# Two builds minutes apart agree about the moment they ran, not about time. The recorded id is the
# check that spans it: it moves only when the enclave's source or pinned dependencies move, so a
# mismatch is either a change you meant (record the new id in the same commit) or drift you didn't.
EXPECTED_ID_PATH="${SCRIPT_DIR}/expected-image-id"
EXPECTED_ID="$(cat "${EXPECTED_ID_PATH}" 2>/dev/null || true)"
if [ -z "${EXPECTED_ID}" ]; then
  echo "::warning::${EXPECTED_ID_PATH} is empty — nothing pins this build across time. Record: ${ID_A}"
elif [ "${ID_A}" != "${EXPECTED_ID}" ]; then
  echo "::error::Image ID ${ID_A} does not match the recorded ${EXPECTED_ID}."
  exit 1
fi

if [ -f "${ENCLAVE_DIR}/eif.sha256.a" ] && [ -f "${ENCLAVE_DIR}/eif.sha256.b" ]; then
  EIF_A="$(cat "${ENCLAVE_DIR}/eif.sha256.a")"
  EIF_B="$(cat "${ENCLAVE_DIR}/eif.sha256.b")"
  echo "EIF sha256 A: ${EIF_A}"
  echo "EIF sha256 B: ${EIF_B}"
  if [ "${EIF_A}" != "${EIF_B}" ]; then
    echo "::error::EIF sha256 drifted between builds."
    exit 1
  fi
  PCR0_A="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json.a")"
  PCR0_B="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json.b")"
  echo "PCR0 A: ${PCR0_A}"
  echo "PCR0 B: ${PCR0_B}"
  if [ "${PCR0_A}" != "${PCR0_B}" ]; then
    echo "::error::PCR0 drifted between builds."
    exit 1
  fi
else
  echo "nitro-cli not available; skipped EIF + PCR0 diff. Image ID match alone does not establish that"
  echo "PCR0 is stable — build-enclave also packages the nitro-cli RPM's kernel/init blobs."
fi

echo
echo "── reproducible ──"
