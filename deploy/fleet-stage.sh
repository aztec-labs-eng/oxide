#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""
export SOURCE_DATE_EPOCH=0
ARTIFACT_KIND="${ARTIFACT_KIND:-all}"
case "$ARTIFACT_KIND" in all|enclave|bundle|proxy|router|registrar|relayer|resolver|account|observer) ;; *) echo 'Invalid ARTIFACT_KIND' >&2; exit 1;; esac
check_input_hash() {
  [ -z "${EXPECTED_INPUT_HASH:-}" ] || [ "$1" = "$EXPECTED_INPUT_HASH" ] || die 'Artifact inputs changed after planning.'
}
log() { echo "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
for var in VERSION PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION PROXY_URI ROUTER_URI REGISTRAR_URI EIF_BUCKET; do
  [ -n "${!var:-}" ] || die "fleet-stage: missing required env ${var}."
done
for t in aws docker jq node sha256sum tar cmp; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done
for kind in PROXY ROUTER REGISTRAR; do
  image_var="${kind}_IMAGE"
  uri_var="${kind}_URI"
  supplied="${!image_var:-}"
  uri="${!uri_var}"
  if [ -n "$supplied" ]; then
    [[ "${supplied%@*}" = "$uri" && "${supplied##*@}" =~ ^sha256:[0-9a-f]{64}$ ]] \
      || die "${kind} image must be a digest reference in ${uri}."
  fi
done
export PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

with_retry() {
  local delay
  for delay in 0 5 15 45; do
    [ "$delay" -eq 0 ] || sleep "$delay"
    if "$@"; then return 0; fi
  done
  return 1
}
ecr_login() {
  aws ecr get-login-password | docker login --username AWS --password-stdin "${1%%/*}" >&2
}

get_object() {
  local key="$1" output="$2"
  if aws s3api get-object --bucket "$EIF_BUCKET" --key "$key" "$output" > /dev/null 2> "$WORK/s3-error"; then
    return 0
  fi
  if grep -q '(NoSuchKey)' "$WORK/s3-error"; then return 3; fi
  cat "$WORK/s3-error" >&2
  return 1
}

INDEX="$WORK/artifact.json"

read_artifact() {
  jq -e '
    .schema == 1 and
    (.pcr0 | test("^[0-9a-fA-F]{96}$")) and (.eifSha256 | test("^[0-9a-f]{64}$")) and
    (.eifS3Key | type == "string" and length > 0) and
    (.measurementsS3Key | type == "string" and length > 0)
  ' "$INDEX" >/dev/null || die "Invalid enclave artifact; refusing to rebuild."
  EIF_S3_KEY="$(jq -r '.eifS3Key' "$INDEX")"
  EIF_SHA="$(jq -r '.eifSha256' "$INDEX")"
  PCR0="$(jq -r '.pcr0' "$INDEX")"
  local measurements_key actual_sha
  measurements_key="$(jq -r '.measurementsS3Key' "$INDEX")"
  get_object "$measurements_key" "$WORK/stored-measurements.json" || die 'Stored enclave measurements are unavailable; refusing to rebuild.'
  jq -e --arg pcr0 "$PCR0" '.Measurements.PCR0 == $pcr0' "$WORK/stored-measurements.json" >/dev/null \
    || die 'Stored enclave measurements disagree with the cache index.'
  get_object "$EIF_S3_KEY" "$WORK/stored.eif" || die 'Stored EIF is unavailable; refusing to rebuild.'
  actual_sha="$(sha256sum "$WORK/stored.eif" | awk '{print $1}')"
  [ "$actual_sha" = "$EIF_SHA" ] || die 'Stored EIF bytes disagree with the recorded digest.'
}

if [ "$ARTIFACT_KIND" = all ] || [ "$ARTIFACT_KIND" = enclave ]; then
if [ -n "${ENCLAVE_ARTIFACT:-}" ]; then
  printf '%s' "$ENCLAVE_ARTIFACT" > "$INDEX"
  log 'Using the explicitly supplied enclave artifact.'
else
  INPUT_HASH="$(node "$SCRIPT_DIR/artifact-inputs.mjs" enclave "$WORK/enclave")"
  check_input_hash "$INPUT_HASH"
  INDEX_KEY="artifacts/enclave-inputs/${INPUT_HASH}/artifact.json"
  if get_object "$INDEX_KEY" "$INDEX"; then
    log "Reusing stored EIF for inputs ${INPUT_HASH}."
  else
    status=$?
    [ "$status" -eq 3 ] || die 'Cannot read the enclave cache.'
    log "Building enclave for inputs ${INPUT_HASH}."
    LOCAL_IMAGE="oxide-tee-enclave:$(basename "$WORK" | tr '[:upper:]' '[:lower:]')"
    IMAGE_TAG="$LOCAL_IMAGE" SKIP_EIF_BUILD=true bash "$WORK/enclave/enclave/build.sh" >&2
    NITRO_IMAGE="oxide-nitro-builder:$(basename "$WORK" | tr '[:upper:]' '[:lower:]')"
    docker build --platform linux/amd64 -q -f "$WORK/enclave/enclave/nitro-builder.Dockerfile" \
      -t "$NITRO_IMAGE" "$WORK/enclave/enclave" >&2
    docker run --rm --platform linux/amd64 -v /var/run/docker.sock:/var/run/docker.sock -v "$WORK":/out \
      "$NITRO_IMAGE" build-enclave --docker-uri "$LOCAL_IMAGE" --output-file /out/oxide-tee.eif \
      > "$WORK/measurements.json"
    PCR0="$(jq -er '.Measurements.PCR0 | select(test("^[0-9a-fA-F]{96}$"))' "$WORK/measurements.json")"
    EIF_SHA="$(sha256sum "$WORK/oxide-tee.eif" | awk '{print $1}')"
    EIF_S3_KEY="artifacts/enclave/${EIF_SHA}/oxide-tee.eif"
    MEASUREMENTS_KEY="artifacts/enclave/${EIF_SHA}/measurements.json"
    with_retry aws s3 cp "$WORK/oxide-tee.eif" "s3://${EIF_BUCKET}/${EIF_S3_KEY}" --no-progress >&2
    with_retry aws s3 cp "$WORK/measurements.json" "s3://${EIF_BUCKET}/${MEASUREMENTS_KEY}" --no-progress >&2
    jq -nc --arg inputHash "$INPUT_HASH" --arg pcr0 "$PCR0" --arg eifSha256 "$EIF_SHA" \
      --arg eifS3Key "$EIF_S3_KEY" --arg measurementsS3Key "$MEASUREMENTS_KEY" \
      '{schema:1,inputHash:$inputHash,pcr0:$pcr0,eifSha256:$eifSha256,eifS3Key:$eifS3Key,measurementsS3Key:$measurementsS3Key}' > "$INDEX"
    if ! aws s3api put-object --bucket "$EIF_BUCKET" --key "$INDEX_KEY" --body "$INDEX" \
      --content-type application/json --if-none-match '*' > /dev/null 2> "$WORK/index-error"; then
      log 'Index write did not complete; reading the stored result.'
      cat "$WORK/index-error" >&2
    fi
    get_object "$INDEX_KEY" "$INDEX" || die 'No complete enclave cache entry was published. Retry the stage.'
  fi
  jq -e --arg hash "$INPUT_HASH" '.inputHash == $hash and
    .eifS3Key == ("artifacts/enclave/" + .eifSha256 + "/oxide-tee.eif") and
    .measurementsS3Key == ("artifacts/enclave/" + .eifSha256 + "/measurements.json")' "$INDEX" > /dev/null \
    || die 'Enclave cache index does not match the requested inputs.'
fi

read_artifact
TAG="eif-${EIF_SHA}"
if [ "$ARTIFACT_KIND" = enclave ]; then cat "$INDEX"; exit 0; fi
fi

if [ "$ARTIFACT_KIND" = all ] || [ "$ARTIFACT_KIND" = bundle ]; then

BUNDLE_HASH="$(node "$SCRIPT_DIR/artifact-inputs.mjs" bundle "$WORK/boot")"
check_input_hash "$BUNDLE_HASH"
BUNDLE_S3_KEY="artifacts/boot/${BUNDLE_HASH}/boot-bundle.tar.gz"
mkdir -p "$WORK/bundle/systemd"
chmod 0755 "$WORK/bundle" "$WORK/bundle/systemd"
install -m 0755 "$WORK/boot"/enclave/fleet/fleet_*.sh "$WORK/bundle/"
install -m 0644 "$WORK/boot"/enclave/fleet/fleet_attestation.mjs "$WORK/bundle/"
install -m 0644 "$WORK/boot"/enclave/systemd/*.service "$WORK/bundle/systemd/"
install -m 0644 "$WORK/boot"/enclave/fleet/systemd/* "$WORK/bundle/systemd/"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$WORK/boot-bundle.tar.gz" -C "$WORK/bundle" .
if get_object "$BUNDLE_S3_KEY" "$WORK/stored-bundle.tar.gz"; then
  cmp -s "$WORK/boot-bundle.tar.gz" "$WORK/stored-bundle.tar.gz" || die 'Stored boot bundle differs from its inputs.'
else
  status=$?
  [ "$status" -eq 3 ] || die 'Cannot read the boot bundle.'
  with_retry aws s3 cp "$WORK/boot-bundle.tar.gz" "s3://${EIF_BUCKET}/${BUNDLE_S3_KEY}" --no-progress >&2
fi

if [ "$ARTIFACT_KIND" = bundle ]; then
  jq -nc --arg key "$BUNDLE_S3_KEY" --arg hash "$BUNDLE_HASH" '{bundleS3Key:$key,inputHash:$hash}'
  exit 0
fi
fi

service_image() {
  local kind="$1" uri="$2" supplied="$3" hash tag digest dockerfile
  if [ -n "$supplied" ]; then
    digest="$(aws ecr describe-images --repository-name "${uri#*/}" --image-ids "imageDigest=${supplied##*@}" --query 'imageDetails[0].imageDigest' --output text)"
  else
    hash="$(node "$SCRIPT_DIR/artifact-inputs.mjs" "$kind" "$WORK/$kind")"
    check_input_hash "$hash"
    case "$kind" in
      proxy|router|registrar) dockerfile="yarn-project/tee-${kind}/Dockerfile" ;;
      relayer) dockerfile="yarn-project/oxide-relayer/Dockerfile" ;;
      resolver) dockerfile="yarn-project/resolver-service/Dockerfile" ;;
      account) dockerfile="yarn-project/account-service/Dockerfile" ;;
      observer) dockerfile="yarn-project/l1-observer/Dockerfile" ;;
    esac
    tag="inputs-${hash}"
    if ! digest="$(aws ecr describe-images --repository-name "${uri#*/}" --image-ids "imageTag=${tag}" \
      --query 'imageDetails[0].imageDigest' --output text 2> "$WORK/ecr-error")"; then
      grep -q '(ImageNotFoundException)' "$WORK/ecr-error" || { cat "$WORK/ecr-error" >&2; die "Cannot read ${kind} image."; }
      docker build --platform linux/amd64 -f "$WORK/$kind/$dockerfile" -t "${uri}:${tag}" "$WORK/$kind" >&2
      with_retry ecr_login "$uri"
      with_retry docker push "${uri}:${tag}" >&2 || log "Push failed; checking stored ${kind} image."
      digest="$(aws ecr describe-images --repository-name "${uri#*/}" --image-ids "imageTag=${tag}" --query 'imageDetails[0].imageDigest' --output text)"
    fi
  fi
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "Invalid ${kind} image digest."
  printf '%s@%s\n' "$uri" "$digest"
}
if [ "$ARTIFACT_KIND" != all ]; then
  [ -n "${ARTIFACT_URI:-}" ] || die 'ARTIFACT_URI is required for a selected service image.'
  SERVICE_IMAGE="$(service_image "$ARTIFACT_KIND" "$ARTIFACT_URI" "${ARTIFACT_IMAGE:-}")"
  jq -nc --arg image "$SERVICE_IMAGE" '{image:$image}'
  exit 0
fi
PROXY_IMAGE="$(service_image proxy "$PROXY_URI" "${PROXY_IMAGE:-}")"
ROUTER_IMAGE="$(service_image router "$ROUTER_URI" "${ROUTER_IMAGE:-}")"
REGISTRAR_IMAGE="$(service_image registrar "$REGISTRAR_URI" "${REGISTRAR_IMAGE:-}")"
jq -nc --arg pcr0 "$PCR0" --arg eifSha256 "$EIF_SHA" --arg eifS3Key "$EIF_S3_KEY" \
  --arg bundleS3Key "$BUNDLE_S3_KEY" --arg tag "$TAG" --arg proxyImage "$PROXY_IMAGE" \
  --arg routerImage "$ROUTER_IMAGE" --arg registrarImage "$REGISTRAR_IMAGE" \
  '{pcr0:$pcr0,eifSha256:$eifSha256,eifS3Key:$eifS3Key,bundleS3Key:$bundleS3Key,tag:$tag,
    proxyImage:$proxyImage,routerImage:$routerImage,registrarImage:$registrarImage}'
