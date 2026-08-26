#!/usr/bin/env bash
# The remote half of `oxide build --remote`: runs on a fresh Ubuntu builder instance under SSM, as
# root. Installs the toolchain the deploy workflow pins, checks the repo out at one commit, runs the
# image build, and pushes every image to its ECR repo under the content tag. The laptop half
# (deploy/build/remote-build.sh) provisions the instance, ships this script, streams the output, and
# tears everything down.
#
# Required env: GIT_SHA, EXPECTED_DIGEST, REPO_HTTPS_URL, TOKEN_PARAM,
# MISSING_IMAGES_SPEC (possibly empty), TEE_CACHE_URI, AZTEC_VERSION, FOUNDRY_VERSION. The instance
# role must allow the token read, ECR push, and CloudWatch log delivery.

set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export HOME="${HOME:-/root}"
export AWS_RETRY_MODE="${AWS_RETRY_MODE:-adaptive}"
export AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-10}"

log() { echo "== $* ==" >&2; }
die() { echo "ERROR: $*" >&2; exit 1; }

for var in GIT_SHA EXPECTED_DIGEST REPO_HTTPS_URL TOKEN_PARAM TEE_CACHE_URI AZTEC_VERSION FOUNDRY_VERSION; do
  [ -n "${!var:-}" ] || die "builder: missing required env ${var}."
done

log "1/6 Toolchain (docker, git, node 24x, foundry ${FOUNDRY_VERSION}, aztec ${AZTEC_VERSION})"
apt-get update -q
apt-get install -yq docker.io docker-buildx git curl jq ca-certificates build-essential python3 python3-setuptools unzip
systemctl enable --now docker
export DOCKER_BUILDKIT=1

# `oxide` resolves infra/environments.yaml before dispatching any command. Ubuntu's `yq` package is
# the incompatible Python wrapper, so install the pinned Go implementation the resolver expects.
YQ_VERSION=v4.45.4
curl -fsSL "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_amd64" \
  -o /usr/local/bin/yq
chmod 0755 /usr/local/bin/yq
yq --version

# Ubuntu server ships no aws CLI, and the token read + every ECR push below need one.
curl -fsSL -o /tmp/awscliv2.zip "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip"
unzip -q /tmp/awscliv2.zip -d /tmp && /tmp/aws/install >/dev/null && rm -rf /tmp/aws /tmp/awscliv2.zip

curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null
apt-get install -yq nodejs
corepack enable

curl -fsSL https://foundry.paradigm.xyz | bash >/dev/null
export PATH="$HOME/.foundry/bin:$PATH"
foundryup --install "$FOUNDRY_VERSION" >/dev/null

# Aztec 5.2.0 moves Foundryup's activated binaries out of a temporary directory and then removes
# that directory. Foundryup 0.0.2+ activates with symlinks, leaving the moved binaries dangling;
# 0.0.1 is the last copying release. Keep every cold installer pinned until Aztec handles symlinks.
curl -fsSL https://install.aztec.network \
  | VERSION="$AZTEC_VERSION" NON_INTERACTIVE=1 FOUNDRYUP_VERSION=0.0.1 bash >/dev/null
export PATH="$HOME/.aztec/current/bin:$HOME/.aztec/current/node_modules/.bin:$HOME/.aztec/bin:$PATH"
# `aztec compile` shells out to a bare `nargo`; the installer only ships the `aztec-nargo` wrapper.
for cand in "$HOME/.aztec/current/internal-bin/nargo" "$HOME/.aztec/current/bin/nargo"; do
  [ -x "$cand" ] && ln -sf "$cand" "$HOME/.aztec/bin/nargo" && break
done

log "2/6 GitHub token (SSM ${TOKEN_PARAM})"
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

prepare_cache tee-base "$TEE_CACHE_URI"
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
ONLY_IMAGES="tee-base"
[ "${#image_names[@]}" -eq 0 ] || ONLY_IMAGES="tee-base,$(IFS=,; printf '%s' "${image_names[*]}")"
export OXIDE_BUILD_CACHE_CONFIG="$CACHE_CONFIG"
OXIDE_TEE_CACHE_FROM="$(jq -r '."tee-base".from // empty' <<<"$CACHE_CONFIG")"
OXIDE_TEE_CACHE_TO="$(jq -r '."tee-base".to // empty' <<<"$CACHE_CONFIG")"
export OXIDE_TEE_CACHE_FROM OXIDE_TEE_CACHE_TO

log "5/7 oxide build (TEE base + ${#image_names[@]} missing source images, concurrency ${OXIDE_BUILD_IMAGE_CONCURRENCY:-6})"
export OXIDE_BUILD_IMAGE_CONCURRENCY="${OXIDE_BUILD_IMAGE_CONCURRENCY:-6}"
./oxide build --only "$ONLY_IMAGES"

log "6/7 Digest check and image push"
DIGEST="$(jq -r .digest .oxide-build/digest.json)"
[ "$DIGEST" = "$EXPECTED_DIGEST" ] \
  || die "built digest ${DIGEST} does not match the expected ${EXPECTED_DIGEST} — the checkout differs from the caller's tree."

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
