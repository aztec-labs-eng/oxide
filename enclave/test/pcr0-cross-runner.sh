#!/usr/bin/env bash
# Cross-runner reproducibility: confirms that two distinct runners (a fresh GHA
# job vs. the previous one, or two physical Nitro hosts) produce the same EIF
# and PCR0 against the same source. Functionally identical to reproduce.sh but
# split out so the cd-dev workflow can opt into the cross-runner gate
# independently — single-runner reproduction is the necessary condition,
# cross-runner is the harder one.
#
# Initially gated off behind OXIDE_ENABLE_CROSS_RUNNER_REPRO=1. The plan is:
#   1. Ship reproduce.sh in cd-dev's build-eif (single-runner).
#   2. Once that's been green for several consecutive dev tags, flip
#      OXIDE_ENABLE_CROSS_RUNNER_REPRO=1 in cd-dev and start gating on this
#      script too. The cross-runner gate exposes nondeterminism that survives
#      a single runner (apt mirror diffs between Hetzner/AWS POPs, kernel
#      version drift affecting tar ordering, etc.) — small effects that
#      reproduce.sh on its own can't catch.
set -euo pipefail

if [ "${OXIDE_ENABLE_CROSS_RUNNER_REPRO:-0}" != "1" ]; then
  echo "pcr0-cross-runner: skipped (set OXIDE_ENABLE_CROSS_RUNNER_REPRO=1 to enable)"
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENCLAVE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# When enabled, this script expects the upstream job (matrix entry "runner-a")
# to have published its image.id + measurements.json to GHA artifacts, and the
# downstream job (matrix entry "runner-b") to have downloaded them. The compare
# is the same shape as reproduce.sh's second-build phase.
PRIOR_IMAGE_ID="${PRIOR_IMAGE_ID:-${ENCLAVE_DIR}/image.id.runner-a}"
PRIOR_MEASUREMENTS="${PRIOR_MEASUREMENTS:-${ENCLAVE_DIR}/measurements.json.runner-a}"

if [ ! -f "${PRIOR_IMAGE_ID}" ]; then
  echo "::error::Missing prior runner image-id at ${PRIOR_IMAGE_ID}."
  echo "         Upstream matrix entry must upload image.id as a workflow artifact."
  exit 1
fi

(cd "${ENCLAVE_DIR}" && ./build.sh)

LOCAL_IMAGE_ID="$(cat "${ENCLAVE_DIR}/image.id")"
PRIOR_ID="$(cat "${PRIOR_IMAGE_ID}")"
echo "Prior image ID: ${PRIOR_ID}"
echo "Local image ID: ${LOCAL_IMAGE_ID}"
if [ "${PRIOR_ID}" != "${LOCAL_IMAGE_ID}" ]; then
  echo "::error::Image ID differs across runners."
  exit 1
fi

if [ -f "${PRIOR_MEASUREMENTS}" ] && [ -f "${ENCLAVE_DIR}/measurements.json" ]; then
  PRIOR_PCR0="$(jq -r '.Measurements.PCR0' "${PRIOR_MEASUREMENTS}")"
  LOCAL_PCR0="$(jq -r '.Measurements.PCR0' "${ENCLAVE_DIR}/measurements.json")"
  echo "Prior PCR0: ${PRIOR_PCR0}"
  echo "Local PCR0: ${LOCAL_PCR0}"
  if [ "${PRIOR_PCR0}" != "${LOCAL_PCR0}" ]; then
    echo "::error::PCR0 differs across runners."
    exit 1
  fi
fi

echo "── cross-runner reproducible ──"
