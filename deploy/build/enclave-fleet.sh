#!/usr/bin/env bash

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

if [ -z "${GITHUB_PACKAGES_TOKEN:-}" ] && command -v gh >/dev/null 2>&1; then
  GITHUB_PACKAGES_TOKEN="$(gh auth token 2>/dev/null)" || true
fi
[ -n "${GITHUB_PACKAGES_TOKEN:-}" ] || die "GITHUB_PACKAGES_TOKEN is unset (and gh auth token gave nothing). Export a PAT with read:packages."
export GITHUB_PACKAGES_TOKEN

with_retry() {
  local -r delays=(5 15 45)
  local -r attempts=$(( ${#delays[@]} + 1 ))
  local n=1
  while true; do
    if "$@"; then
      return 0
    fi
    if [ "$n" -ge "$attempts" ]; then
      log "  command failed after ${attempts} attempts: $*"
      return 1
    fi
    local delay="${delays[$((n - 1))]}"
    log "  attempt ${n}/${attempts} failed: $* — retrying in ${delay}s"
    sleep "$delay"
    n=$((n + 1))
  done
}

ecr_login() {
  aws ecr get-login-password | docker login --username AWS --password-stdin "${TEE_URI%%/*}"
}

for var in VERSION PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION TEE_URI PROXY_URI ROUTER_URI REGISTRAR_URI EIF_BUCKET; do
  [ -n "${!var:-}" ] || die "enclave-fleet: missing required env ${var}."
done
for t in aws docker jq git sha256sum tar; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

export PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION

PORTAL_HASH="$(printf '%s' "${PORTAL_ADDRESS}/${L1_CHAIN_ID}/${L2_TOKEN_ADDRESS}/${ROLLUP_VERSION}" | sha256sum | cut -c1-12)"
TAG="${VERSION}-$(oxide::git_build_tag "$REPO_ROOT")-${PORTAL_HASH}"

ecr_tag_exists() { aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" >/dev/null 2>&1; }

all_present() {
  ecr_tag_exists "${TEE_URI##*/}" "$TAG" && ecr_tag_exists "${PROXY_URI##*/}" "$TAG" \
    && ecr_tag_exists "${ROUTER_URI##*/}" "$TAG" && ecr_tag_exists "${REGISTRAR_URI##*/}" "$TAG" \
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
PROXY_IMAGE="${PROXY_URI}:${TAG}"
ROUTER_IMAGE="${ROUTER_URI}:${TAG}"
REGISTRAR_IMAGE="${REGISTRAR_URI}:${TAG}"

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
  log "== Build enclave image =="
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
  with_retry aws s3 cp "$WORK/oxide-tee.eif" "s3://${EIF_BUCKET}/${EIF_S3_KEY}" --no-progress --metadata "sha256=${EIF_SHA}"
  with_retry aws s3 cp "$WORK/measurements.json" "s3://${EIF_BUCKET}/${MEASUREMENTS_S3_KEY}" --no-progress
  with_retry aws s3 cp "$WORK/boot-bundle.tar.gz" "s3://${EIF_BUCKET}/${BUNDLE_S3_KEY}" --no-progress

  log "== Build proxy / router / registrar images =="
  SECRET_ARG=(--secret "id=github_packages_token,env=GITHUB_PACKAGES_TOKEN" --provenance=false --sbom=false)
  docker build --platform "$OXIDE_IMAGE_PLATFORM" "${SECRET_ARG[@]}" -f "${REPO_ROOT}/yarn-project/tee-proxy/Dockerfile" -t oxide-tee-proxy:latest "${REPO_ROOT}"
  docker build --platform "$OXIDE_IMAGE_PLATFORM" "${SECRET_ARG[@]}" -f "${REPO_ROOT}/yarn-project/tee-router/Dockerfile" -t oxide-tee-router:latest "${REPO_ROOT}"
  docker build --platform "$OXIDE_IMAGE_PLATFORM" "${SECRET_ARG[@]}" -f "${REPO_ROOT}/yarn-project/tee-registrar/Dockerfile" -t oxide-tee-registrar:latest "${REPO_ROOT}"

  log "== Push images to ECR (${TAG}) =="
  with_retry ecr_login
  for pair in "oxide-tee-enclave:latest=${TEE_IMAGE}" "oxide-tee-proxy:latest=${PROXY_IMAGE}" \
              "oxide-tee-router:latest=${ROUTER_IMAGE}" "oxide-tee-registrar:latest=${REGISTRAR_IMAGE}"; do
    local_tag="${pair%%=*}"
    remote="${pair#*=}"
    repo="$(basename "${remote%%:*}")"
    if ecr_tag_exists "$repo" "$TAG"; then
      log "  ${remote} already in ECR; skipping push."
      continue
    fi
    docker tag "$local_tag" "$remote"
    with_retry docker push "$remote"
  done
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
