#!/usr/bin/env bash
# Builds the enclave EIF from an artifact-inputs.mjs snapshot into <out-dir>/oxide-tee.eif and <out-dir>/measurements.json.
set -euo pipefail

[ "$#" -eq 2 ] || { echo "Usage: $0 <snapshot-dir> <out-dir>" >&2; exit 1; }
SNAPSHOT="$(cd "$1" && pwd)"
OUT="$(cd "$2" && pwd)"
TAG="$(basename "$OUT" | tr '[:upper:]' '[:lower:]')"
LOCAL_IMAGE="oxide-tee-enclave:${TAG}"
NITRO_IMAGE="oxide-nitro-builder:${TAG}"

IMAGE_TAG="$LOCAL_IMAGE" SKIP_EIF_BUILD=true bash "$SNAPSHOT/enclave/build.sh" >&2
docker build --platform linux/amd64 -q -f "$SNAPSHOT/enclave/nitro-builder.Dockerfile" \
  -t "$NITRO_IMAGE" "$SNAPSHOT/enclave" >&2
docker run --rm --platform linux/amd64 -v /var/run/docker.sock:/var/run/docker.sock -v "$OUT":/out \
  "$NITRO_IMAGE" build-enclave --docker-uri "$LOCAL_IMAGE" --output-file /out/oxide-tee.eif \
  > "$OUT/measurements.json"
