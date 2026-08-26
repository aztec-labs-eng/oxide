#!/usr/bin/env bash
# The remote half of `oxide build --remote`: runs on a fresh Ubuntu builder instance under SSM, as
# root. Installs the toolchain the deploy workflow pins, checks the repo out at one commit, runs the
# image build, and pushes every image to its ECR repo under the content tag. The laptop half
# (deploy/build/remote-build.sh) provisions the instance, ships this script, streams the output, and
# tears everything down.
#
# Required env: GIT_SHA, EXPECTED_DIGEST, REPO_HTTPS_URL, TOKEN_PARAM, TOOLCHAIN_SCRIPT,
# MISSING_IMAGES_SPEC (possibly empty), TEE_CACHE_URI, HOST_ARTIFACTS_CACHE_URI, AZTEC_VERSION,
# FOUNDRY_VERSION, IMAGE_DOCKERFILES_SPEC, BUILD_TEE_BASE. The instance role must allow the token
# read, ECR push, and CloudWatch log delivery.

set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export HOME="${HOME:-/root}"
export AWS_RETRY_MODE="${AWS_RETRY_MODE:-adaptive}"
export AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-10}"

log() { echo "== $* ==" >&2; }
die() { echo "ERROR: $*" >&2; exit 1; }

for var in GIT_SHA EXPECTED_DIGEST REPO_HTTPS_URL TOKEN_PARAM TOOLCHAIN_SCRIPT TEE_CACHE_URI HOST_ARTIFACTS_CACHE_URI AZTEC_VERSION FOUNDRY_VERSION BUILD_TEE_BASE; do
  [ -n "${!var:-}" ] || die "builder: missing required env ${var}."
done
[ "${MISSING_IMAGES_SPEC+x}" = x ] || die "builder: missing required env MISSING_IMAGES_SPEC."
[ "${IMAGE_DOCKERFILES_SPEC+x}" = x ] || die "builder: missing required env IMAGE_DOCKERFILES_SPEC."
case "$BUILD_TEE_BASE" in true | false) ;; *) die "BUILD_TEE_BASE must be true or false." ;; esac

log "1/7 Toolchain (prebuilt AMI or pinned stock-Ubuntu recovery)"
AZTEC_VERSION="$AZTEC_VERSION" FOUNDRY_VERSION="$FOUNDRY_VERSION" bash "$TOOLCHAIN_SCRIPT"
export DOCKER_BUILDKIT=1
export PATH="$HOME/.foundry/bin:$PATH"
export PATH="$HOME/.aztec/current/bin:$HOME/.aztec/current/node_modules/.bin:$HOME/.aztec/bin:$PATH"

log "2/7 GitHub token (SSM ${TOKEN_PARAM})"
TOKEN="$(aws ssm get-parameter --name "$TOKEN_PARAM" --with-decryption --query Parameter.Value --output text)"
[ -n "$TOKEN" ] && [ "$TOKEN" != None ] || die "token parameter ${TOKEN_PARAM} is empty."
export GITHUB_PACKAGES_TOKEN="$TOKEN"
# Route every github.com fetch (the clone and any submodule, whatever URL form it pins) through the token.
git config --global url."https://x-access-token:${TOKEN}@github.com/".insteadOf "https://github.com/"
git config --global url."https://x-access-token:${TOKEN}@github.com/".insteadOf "git@github.com:" --add

log "3/7 Checkout ${GIT_SHA}"
mkdir -p /build && cd /build
git init -q oxide && cd oxide
git remote add origin "$REPO_HTTPS_URL"
git fetch -q --depth 1 origin "$GIT_SHA"
git checkout -q FETCH_HEAD

# Fail explicitly if the cold builder ever loses a prerequisite needed before the build starts.
yq -e -o=json '.' infra/environments.yaml | jq -e . >/dev/null

log "4/7 BuildKit registry cache"
REGISTRY="${TEE_CACHE_URI%/*}"
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
BUILDER=oxide-remote-builder
docker buildx inspect "$BUILDER" >/dev/null 2>&1 \
  || docker buildx create --name "$BUILDER" --driver docker-container --use >/dev/null
docker buildx inspect "$BUILDER" --bootstrap >/dev/null
export OXIDE_BUILDX_BUILDER="$BUILDER"

CACHE_CONFIG='{}'
CACHE_TARGETS=()
prepare_cache() {
  local name="$1" uri="$2" repo tag current previous_tag from="" to=""
  [ "${uri%/*}" = "$REGISTRY" ] || die "cache repository ${uri} is outside builder registry ${REGISTRY}."
  repo="${uri##*/}"
  tag="buildcache-v1-${EXPECTED_DIGEST}"
  current="${uri}:${tag}"
  if aws ecr describe-images --repository-name "$repo" --image-ids "imageTag=${tag}" >/dev/null 2>&1; then
    from="$current"
  else
    previous_tag="$(aws ecr describe-images --repository-name "$repo" --filter tagStatus=TAGGED --output json \
      | jq -r '[.imageDetails[] | . as $image | .imageTags[]? | select(startswith("buildcache-v1-")) |
          {tag:., pushed:$image.imagePushedAt}] | sort_by(.pushed) | last | .tag // empty')"
    [ -z "$previous_tag" ] || from="${uri}:${previous_tag}"
    to="$current"
  fi
  CACHE_CONFIG="$(jq -c --arg name "$name" --arg from "$from" --arg to "$to" \
    '. + {($name): ({from:$from,to:$to} | with_entries(select(.value != "")))}' <<<"$CACHE_CONFIG")"
  CACHE_TARGETS+=("${name}=${current}")
  log "  ${name}: import=${from:-cold} export=${to:-already-present}"
}

if [ "$BUILD_TEE_BASE" = true ]; then
  prepare_cache tee-base "$TEE_CACHE_URI"
fi
missing_pairs=()
if [ -n "${MISSING_IMAGES_SPEC:-}" ]; then
  IFS=',' read -r -a missing_pairs <<<"$MISSING_IMAGES_SPEC"
fi
image_names=()
for pair in "${missing_pairs[@]}"; do
  name="${pair%%=*}"
  uri="${pair#*=}"
  prepare_cache "$name" "$uri"
  image_names+=("$name")
done
export OXIDE_BUILD_CACHE_CONFIG="$CACHE_CONFIG"
OXIDE_TEE_CACHE_FROM="$(jq -r '."tee-base".from // empty' <<<"$CACHE_CONFIG")"
OXIDE_TEE_CACHE_TO="$(jq -r '."tee-base".to // empty' <<<"$CACHE_CONFIG")"
export OXIDE_TEE_CACHE_FROM OXIDE_TEE_CACHE_TO

# Docker can reuse the compiled workspace layers from its registry cache, but it still checksums
# every COPY source first. A clean checkout intentionally lacks generated Noir artifacts and L1 ABI
# bindings, so cache those build-context inputs separately under a digest of only the sources and
# toolchain versions that produce them. Unrelated application/deploy changes keep this key stable.
host_artifacts_digest() {
  {
    printf '%s\n' 'oxide-host-artifacts-v1'
    printf 'node=%s\naztec=%s\nfoundry=%s\n' "$(node --version)" "$AZTEC_VERSION" "$FOUNDRY_VERSION"
    git ls-tree -r HEAD -- \
      deploy/build/repo.sh \
      noir-projects \
      l1-contracts \
      yarn-project/l1-contracts \
      yarn-project/noir-contracts.js \
      yarn-project/package.json \
      yarn-project/yarn.lock \
      yarn-project/.yarnrc.yml \
      yarn-project/tsconfig.base.json
  } | sha256sum | awk '{print $1}'
}

restore_host_artifacts() {
  local image="$1" container
  docker pull "$image" >/dev/null
  # A dedicated cache image is FROM scratch and deliberately has no runtime command. `docker create`
  # only needs a placeholder command so its filesystem can be copied; the container is never run.
  container="$(docker create "$image" /bin/true)"
  mkdir -p \
    noir-projects \
    yarn-project/l1-contracts/src/abis \
    yarn-project/noir-contracts.js/src \
    yarn-project/noir-contracts.js/artifacts
  docker cp "${container}:/repo/noir-projects/." noir-projects/
  docker cp "${container}:/repo/yarn-project/l1-contracts/src/abis/." yarn-project/l1-contracts/src/abis/
  docker cp "${container}:/repo/yarn-project/noir-contracts.js/src/." yarn-project/noir-contracts.js/src/
  docker cp "${container}:/repo/yarn-project/noir-contracts.js/artifacts/." yarn-project/noir-contracts.js/artifacts/
  docker cp "${container}:/repo/yarn-project/noir-contracts.js/codegenCache.json" \
    yarn-project/noir-contracts.js/codegenCache.json
  docker rm "$container" >/dev/null
}

ensure_host_artifacts() {
  local digest tag image repo
  digest="$(host_artifacts_digest)"
  tag="host-artifacts-v1-${digest}"
  image="${HOST_ARTIFACTS_CACHE_URI}:${tag}"
  repo="${HOST_ARTIFACTS_CACHE_URI##*/}"
  if aws ecr describe-images --repository-name "$repo" --image-ids "imageTag=${tag}" >/dev/null 2>&1; then
    log "  host artifacts: restore ${image}"
    restore_host_artifacts "$image"
    return
  fi

  log "  host artifacts: cache miss ${tag}; compiling once"
  ./deploy/build/repo.sh
  docker buildx build \
    --builder "$BUILDER" --platform "${OXIDE_IMAGE_PLATFORM:-linux/amd64}" \
    --provenance=false --sbom=false --push \
    -f deploy/build/remote/host-artifacts.Dockerfile -t "$image" .
  log "  host artifacts: published ${image}"
}

declare -A dockerfiles=()
IFS=',' read -r -a dockerfile_pairs <<<"$IMAGE_DOCKERFILES_SPEC"
for pair in "${dockerfile_pairs[@]}"; do
  name="${pair%%=*}"
  dockerfile="${pair#*=}"
  [ -n "$name" ] && [ -n "$dockerfile" ] && [ "$dockerfile" != "$pair" ] \
    || die "invalid IMAGE_DOCKERFILES_SPEC entry '${pair}'."
  [ -f "$dockerfile" ] || die "Dockerfile for ${name} not found: ${dockerfile}."
  dockerfiles["$name"]="$dockerfile"
done

build_source_image() {
  local name="$1" dockerfile="${dockerfiles[$1]:-}" from to
  [ -n "$dockerfile" ] || die "no Dockerfile supplied for image ${name}."
  from="$(jq -r --arg name "$name" '.[$name].from // empty' <<<"$CACHE_CONFIG")"
  to="$(jq -r --arg name "$name" '.[$name].to // empty' <<<"$CACHE_CONFIG")"
  local cache_args=()
  [ -z "$from" ] || cache_args+=(--cache-from "type=registry,ref=${from}")
  [ -z "$to" ] || cache_args+=(--cache-to "type=registry,ref=${to},mode=max,image-manifest=true,oci-mediatypes=true")
  docker buildx build \
    --builder "$BUILDER" --load \
    --platform "${OXIDE_IMAGE_PLATFORM:-linux/amd64}" \
    --provenance=false --sbom=false \
    --secret id=github_packages_token,env=GITHUB_PACKAGES_TOKEN \
    --build-arg "SOURCE_DATE_EPOCH=$(git log -1 --format=%ct HEAD)" \
    ${cache_args[@]+"${cache_args[@]}"} \
    -f "$dockerfile" -t "oxide-${name}:${EXPECTED_DIGEST}" .
}

build_task() {
  local name="$1"
  if [ "$name" = tee-base ]; then
    SOURCE_DATE_EPOCH=0 bash enclave/build.sh --base-only
  else
    build_source_image "$name"
  fi
}

tasks=()
[ "$BUILD_TEE_BASE" != true ] || tasks+=(tee-base)
tasks+=("${image_names[@]}")
width="${OXIDE_BUILD_IMAGE_CONCURRENCY:-6}"
[[ "$width" =~ ^[1-9][0-9]*$ ]] || die "OXIDE_BUILD_IMAGE_CONCURRENCY must be a positive integer."
if [ "${#image_names[@]}" -gt 0 ]; then
  ensure_host_artifacts
fi
log "5/7 direct image build (${#tasks[@]} task(s), concurrency ${width}; no host compile)"
failures=()
for ((offset = 0; offset < ${#tasks[@]}; offset += width)); do
  pids=()
  labels=()
  for ((index = offset; index < ${#tasks[@]} && index < offset + width; index++)); do
    label="${tasks[$index]}"
    (set -o pipefail; build_task "$label" 2>&1 | sed -u "s/^/[${label}] /") &
    pids+=("$!")
    labels+=("$label")
  done
  for index in "${!pids[@]}"; do
    wait "${pids[$index]}" || failures+=("${labels[$index]}")
  done
done
[ "${#failures[@]}" -eq 0 ] || die "image build failed: ${failures[*]}."

log "6/7 Digest check and image push"
DIGEST="$(git rev-parse HEAD)"
[ "$DIGEST" = "$GIT_SHA" ] && [ "$DIGEST" = "$EXPECTED_DIGEST" ] \
  || die "checkout digest ${DIGEST} does not match source ${GIT_SHA}/${EXPECTED_DIGEST}."
git diff --quiet HEAD -- || die "image build modified tracked source files; refusing to publish."
[ -z "$(git ls-files --others --exclude-standard)" ] \
  || die "image build created non-ignored source files; refusing to publish."

for pair in "${missing_pairs[@]}"; do
  name="${pair%%=*}"
  uri="${pair#*=}"
  LOCAL_IMAGE="oxide-${name}:${DIGEST}" REMOTE_URI="$uri" TAG="$DIGEST" FORCE=false \
    bash deploy/build/push-image.sh
done

log "7/7 Verify immutable registry caches"
for target in "${CACHE_TARGETS[@]}"; do
  name="${target%%=*}"
  current="${target#*=}"
  repo="${current%:*}"
  repo="${repo##*/}"
  tag="${current##*:}"
  aws ecr describe-images --repository-name "$repo" --image-ids "imageTag=${tag}" >/dev/null \
    || die "BuildKit did not publish expected cache ${current}."
  log "  ${name}: ${current}"
done

log "remote build complete: ${DIGEST}"
