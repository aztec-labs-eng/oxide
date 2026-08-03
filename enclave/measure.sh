#!/usr/bin/env bash
# Assemble the EIF from an already-built enclave image and emit its measurements.
#
# Shared by deploy/fleet-stage.sh and test/reproduce.sh so the gate compares the measurement the deploy
# allow-lists. build-enclave talks only to the Docker daemon, so this needs no Nitro hardware.
#
# Usage: measure.sh <out-dir> [image-tag]
#   writes <out-dir>/oxide-tee.eif and <out-dir>/measurements.json; measurements also go to stderr.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${1:?usage: measure.sh <out-dir> [image-tag]}"
IMAGE_TAG="${2:-oxide-tee-enclave:latest}"

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

# amd64 explicitly: nitro-cli's kernel/init blobs are architecture-specific, so an arm64 builder would
# assemble an EIF the x86_64 Nitro host cannot run.
docker build -q --platform linux/amd64 \
    -f "${SCRIPT_DIR}/nitro-builder.Dockerfile" \
    -t oxide-nitro-builder \
    "${SCRIPT_DIR}" >&2

docker run --rm --platform linux/amd64 \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${OUT_DIR}":/out \
    oxide-nitro-builder build-enclave \
    --docker-uri "${IMAGE_TAG}" \
    --output-file /out/oxide-tee.eif \
    | tee "${OUT_DIR}/measurements.json" >&2
