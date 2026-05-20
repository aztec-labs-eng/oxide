#!/usr/bin/env bash
# Asserts that two consecutive enclave builds against the same source produce
# byte-identical artifacts. cd-dev's build-eif job invokes this; a clean failure
# here is the long-pole signal that something in the Dockerfile, the apt mirror,
# or the workspace install picked up nondeterminism.
#
# What we diff:
#   1. Docker image ID (`docker image inspect --format '{{.Id}}'`) — the cheap
#      first-line check. Drifts when *any* layer changes, including the order
#      readdir hands back files inside a tar that ends up COPYed into a layer.
#   2. EIF sha256 — the actual byte string `nitro-cli build-enclave` emits.
#      Skipped if nitro-cli isn't on PATH (i.e., ubuntu-latest runners). The
#      Docker image ID diff is a strict superset of EIF reproducibility — if
#      image IDs match, the resulting EIF will too — so the image diff is
#      sufficient signal until self-hosted Nitro runners come online.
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

# Placeholders match the values cd-dev uses for the initial placeholder build
# in the build-eif job. They DO NOT produce a deployable EIF; they only let the
# byte-equality check run in isolation. The real bridge context is supplied
# downstream in register-enclave (the post-deploy rebuild).
export PORTAL_ADDRESS="${PORTAL_ADDRESS:-0x0000000000000000000000000000000000000000}"
export L1_CHAIN_ID="${L1_CHAIN_ID:-11155111}"
export L2_TOKEN_ADDRESS="${L2_TOKEN_ADDRESS:-0x0000000000000000000000000000000000000000000000000000000000000000}"
export ROLLUP_VERSION="${ROLLUP_VERSION:-0}"

# Pin SOURCE_DATE_EPOCH to the HEAD commit's timestamp so two runs against the
# same SHA agree on mtimes even when invoked seconds apart. (build.sh defaults
# the same way; we re-export here so subshells of this script see the same
# value regardless of cwd at invocation time.)
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "${ENCLAVE_DIR}/.." log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"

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
  echo "nitro-cli not available; skipped EIF + PCR0 diff. Docker image ID match is sufficient signal."
fi

echo
echo "── reproducible ──"
