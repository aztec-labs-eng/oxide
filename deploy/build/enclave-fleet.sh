#!/usr/bin/env bash
# Stamp the portal-bound enclave image, build + measure the EIF, and upload the version's fleet
# artifacts. This is the one deploy-time image operation left: the portal context is baked into PCR0,
# so the enclave cannot be pre-built. Its source-only prefix is pre-warmed by `oxide build`
# (enclave/build.sh --base-only), so the stamp here is a cache-hit of stages 1–3 plus trailing layers.
# The proxy/router/registrar sidecars arrive pre-pushed as PROXY_IMAGE/ROUTER_IMAGE/REGISTRAR_IMAGE.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

FORCE="${FORCE:-false}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

export OXIDE_IMAGE_PLATFORM="${OXIDE_IMAGE_PLATFORM:-linux/amd64}"

log() { echo "$*" >&2; }
die() { echo "ERROR: $*" >&2; exit 1; }

# The stamp normally cache-hits, but a cold builder rebuilds the workspace stage, which needs the token.
oxide::require_packages_token

for var in VERSION PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION TEE_URI \
  PROXY_IMAGE ROUTER_IMAGE REGISTRAR_IMAGE BUILD_DIGEST EIF_BUCKET; do
  [ -n "${!var:-}" ] || die "enclave-fleet: missing required env ${var}."
done
for t in aws docker jq git sha256sum tar; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

export PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION

PORTAL_HASH="$(printf '%s' "${PORTAL_ADDRESS}/${L1_CHAIN_ID}/${L2_TOKEN_ADDRESS}/${ROLLUP_VERSION}" | sha256sum | cut -c1-12)"
TAG="${VERSION}-${BUILD_DIGEST}-${PORTAL_HASH}"

all_present() {
  oxide::ecr_tag_exists "${TEE_URI##*/}" "$TAG" \
    && aws s3api head-object --bucket "$EIF_BUCKET" --key "versions/${VERSION}/${TAG}/oxide-tee.eif" >/dev/null 2>&1
}

if [ "$FORCE" = true ] && all_present; then
  TAG="${TAG}-$(date +%s)"
  log "Artifacts for the commit already present; --force rebuild under fresh tag ${TAG}."
fi

EIF_S3_KEY="versions/${VERSION}/${TAG}/oxide-tee.eif"
BUNDLE_S3_KEY="versions/${VERSION}/${TAG}/boot-bundle.tar.gz"
MEASUREMENTS_S3_KEY="versions/${VERSION}/${TAG}/measurements.json"
TEE_IMAGE="${TEE_URI}:${TAG}"

cat >&2 <<EOF
Fleet artifacts for '${VERSION}' (portal context baked into PCR0):
  portal     : ${PORTAL_ADDRESS}
  l2 token   : ${L2_TOKEN_ADDRESS}
  l1 chain   : ${L1_CHAIN_ID}
  rollup ver : ${ROLLUP_VERSION}
  tag        : ${TAG}
  eif        : s3://${EIF_BUCKET}/${EIF_S3_KEY}
EOF

if all_present; then
  log "== All artifacts for ${TAG} already present — reusing =="
  PCR0="$(aws s3 cp "s3://${EIF_BUCKET}/${MEASUREMENTS_S3_KEY}" - | jq -r '.Measurements.PCR0')"
  EIF_SHA="$(aws s3api head-object --bucket "$EIF_BUCKET" --key "$EIF_S3_KEY" --query 'Metadata.sha256' --output text)"
  [ -n "$PCR0" ] && [ "$PCR0" != null ] || die "measurements for ${TAG} missing PCR0."
  [[ "$EIF_SHA" =~ ^[0-9a-f]{64}$ ]] \
    || die "s3://${EIF_BUCKET}/${EIF_S3_KEY} has no sha256 metadata (got '${EIF_SHA}'); rebuild with FORCE=true rather than reusing an unverifiable EIF."
else
  TEE_CACHE_TAG="$(aws ecr describe-images --repository-name "${TEE_URI##*/}" --filter tagStatus=TAGGED --output json 2>/dev/null \
    | jq -r '[.imageDetails[] | . as $image | .imageTags[]? | select(startswith("buildcache-v1-")) |
        {tag:., pushed:$image.imagePushedAt}] | sort_by(.pushed) | last | .tag // empty' || true)"
  if [ -n "$TEE_CACHE_TAG" ]; then
    export OXIDE_TEE_CACHE_FROM="${TEE_URI}:${TEE_CACHE_TAG}"
    oxide::with_retry oxide::ecr_login "$TEE_URI"
    log "== Import remote TEE source cache (${OXIDE_TEE_CACHE_FROM}) =="
  else
    log "== No remote TEE source cache found; the portal stamp will build cold =="
  fi

  log "== Stamp enclave image (portal layers over the pre-warmed base) =="
  "${REPO_ROOT}/enclave/build.sh"

  log "== Build EIF + measure PCR0 (nitro-cli in Docker) =="
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  docker build --platform "$OXIDE_IMAGE_PLATFORM" --provenance=false --sbom=false -q \
    -f "${REPO_ROOT}/enclave/nitro-builder.Dockerfile" -t oxide-nitro-builder "${REPO_ROOT}/enclave" >&2
  docker run --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$WORK":/out \
    oxide-nitro-builder build-enclave \
    --docker-uri oxide-tee-enclave:latest \
    --output-file /out/oxide-tee.eif \
    | tee "$WORK/measurements.json" >&2
  PCR0="$(jq -r '.Measurements.PCR0' "$WORK/measurements.json")"
  EIF_SHA="$(sha256sum "$WORK/oxide-tee.eif" | awk '{print $1}')"
  [ -n "$PCR0" ] && [ "$PCR0" != null ] || die "nitro-cli did not report a PCR0."
  log "  PCR0=${PCR0}"
  log "  eifSha256=${EIF_SHA}"

  BUNDLE="$WORK/bundle"
  mkdir -p "$BUNDLE/systemd"
  install -m 0755 "${REPO_ROOT}"/enclave/fleet/fleet_*.sh "$BUNDLE/"
  install -m 0644 "${REPO_ROOT}"/enclave/fleet/fleet_attestation.mjs "$BUNDLE/"
  install -m 0644 "${REPO_ROOT}"/enclave/systemd/*.service "$BUNDLE/systemd/"
  install -m 0644 "${REPO_ROOT}"/enclave/fleet/systemd/* "$BUNDLE/systemd/"
  tar -czf "$WORK/boot-bundle.tar.gz" -C "$BUNDLE" .

  log "== Upload EIF + bundle to s3://${EIF_BUCKET} =="
  oxide::with_retry aws s3 cp "$WORK/oxide-tee.eif" "s3://${EIF_BUCKET}/${EIF_S3_KEY}" --no-progress --metadata "sha256=${EIF_SHA}"
  oxide::with_retry aws s3 cp "$WORK/measurements.json" "s3://${EIF_BUCKET}/${MEASUREMENTS_S3_KEY}" --no-progress
  oxide::with_retry aws s3 cp "$WORK/boot-bundle.tar.gz" "s3://${EIF_BUCKET}/${BUNDLE_S3_KEY}" --no-progress

  log "== Push stamped enclave image to ECR (${TAG}) =="
  if oxide::ecr_tag_exists "${TEE_URI##*/}" "$TAG"; then
    log "  ${TEE_IMAGE} already in ECR; skipping push."
  else
    docker tag oxide-tee-enclave:latest "$TEE_IMAGE"
    oxide::with_retry oxide::ecr_login "$TEE_URI"
    oxide::with_retry docker push "$TEE_IMAGE"
  fi
fi

jq -nc \
  --arg pcr0 "$PCR0" \
  --arg eifSha256 "$EIF_SHA" \
  --arg eifS3Key "$EIF_S3_KEY" \
  --arg bundleS3Key "$BUNDLE_S3_KEY" \
  --arg tag "$TAG" \
  --arg proxyImage "$PROXY_IMAGE" \
  --arg routerImage "$ROUTER_IMAGE" \
  --arg registrarImage "$REGISTRAR_IMAGE" \
  '{pcr0:$pcr0, eifSha256:$eifSha256, eifS3Key:$eifS3Key, bundleS3Key:$bundleS3Key, tag:$tag,
    proxyImage:$proxyImage, routerImage:$routerImage, registrarImage:$registrarImage}'
