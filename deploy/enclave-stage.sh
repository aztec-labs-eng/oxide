#!/usr/bin/env bash
#
# Genuinely-shell half of the per-version enclave step (steps/enclave.ts wraps this). Builds the
# oxide-tee + proxy images with this version's portal context baked in (committed by PCR0), pushes
# them to ECR, launches-or-reuses the per-version Nitro host, stages the EIF on it over SSM, and
# health-gates the proxy. Emits the result as one JSON line on stdout:
#
#   {"pcr0":"…","enclaveUrl":"http://<ip>:<port>/rpc","eifSha256":"…","instanceId":"i-…"}
#
# All inputs arrive via env (the TS step resolves them from SSM); all diagnostics go to stderr so the
# single stdout line is clean JSON. Inputs:
#   VERSION                 the per-version slot id (e.g. v4)
#   ENV_NAME                env name (default dev)
#   PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION   portal context baked into PCR0
#   TEE_URI PROXY_URI       ECR repo URIs for the two images
#   LAUNCH_TEMPLATE_ID      per-version host launch template
#   FORCE                   "true" rebuilds the image + re-stages an existing host
#   PROXY_HTTP_PORT         proxy port (default 8080)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=enclave/aws/lib.sh
source "${REPO_ROOT}/enclave/aws/lib.sh"

ENV_NAME="${ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
PROXY_HTTP_PORT="${PROXY_HTTP_PORT:-${TEE_PROXY_PORT:-8080}}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

log() { echo "$*" >&2; }
die() { echo "ERROR: $*" >&2; exit 1; }

# Run a command, retrying on failure with bounded exponential-ish backoff. ECR
# login + image pushes traverse the network and the local DNS resolver, so a
# transient blip (DNS "server misbehaving", i/o timeout, TLS handshake, ECR
# throttling) on a single attempt is retried rather than aborting a deep run.
# The command runs as its own pipeline per attempt, so its exit status under
# `set -o pipefail` (e.g. a failing `docker login` at the tail of a pipe) drives
# the retry. Fails hard only after the final attempt.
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

# Whole login pipeline as one unit so its pipefail exit status drives with_retry.
ecr_login() {
  aws ecr get-login-password | docker login --username AWS --password-stdin "${IMAGE_URI%%/*}"
}

for var in VERSION PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION TEE_URI PROXY_URI LAUNCH_TEMPLATE_ID; do
  [ -n "${!var:-}" ] || die "enclave-stage: missing required env ${var}."
done
for t in aws docker jq git sha256sum; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

export PORTAL_ADDRESS L2_TOKEN_ADDRESS L1_CHAIN_ID ROLLUP_VERSION

# ---------- ECR image URIs ----------

# Tag images by version + commit + a hash of the portal context. The portal context (portal, chain,
# L2 token, rollup version) is baked into the image as build args and committed by PCR0, so the tag
# must include it: redeploying the same version at the same commit with a *different* portal (e.g.
# after `teardown --complete`) must rebuild, not reuse the stale image. Same inputs ⇒ same tag ⇒
# reuse (the build is deterministic). FORCE pushes under a fresh tag instead of failing on the
# immutable-tag overwrite.
PORTAL_HASH="$(printf '%s' "${PORTAL_ADDRESS}/${L1_CHAIN_ID}/${L2_TOKEN_ADDRESS}/${ROLLUP_VERSION}" | sha256sum | cut -c1-12)"
TAG="${VERSION}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)-${PORTAL_HASH}"
TEE_REPO="${TEE_URI##*/}"
PROXY_REPO="${PROXY_URI##*/}"

ecr_tag_exists() { aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" >/dev/null 2>&1; }

# Track each image's presence independently: the two are pushed sequentially below, so a prior run
# can leave one tag present and the other absent (a transient blip between the pushes).
tee_exists=false
proxy_exists=false
if ecr_tag_exists "$TEE_REPO" "$TAG"; then tee_exists=true; fi
if ecr_tag_exists "$PROXY_REPO" "$TAG"; then proxy_exists=true; fi

# --force, with both already present, pushes under a fresh tag rather than failing on the
# immutable-tag overwrite. (A partial state isn't both-present, so it falls through to the per-image
# push guards below, which complete the missing half.)
if [ "$FORCE" = true ] && [ "$tee_exists" = true ] && [ "$proxy_exists" = true ]; then
  TAG="${TAG}-$(date +%s)"
  tee_exists=false
  proxy_exists=false
  log "Images for the commit already in ECR; --force rebuild under fresh tag ${TAG}."
fi

# Build whenever either image is missing — a partial prior push leaves one behind, and the build is
# deterministic, so rebuilding to recover the missing half reproduces the present half too.
need_build=true
if [ "$tee_exists" = true ] && [ "$proxy_exists" = true ]; then
  need_build=false
fi
IMAGE_URI="${TEE_URI}:${TAG}"
PROXY_IMAGE_URI="${PROXY_URI}:${TAG}"

cat >&2 <<EOF
Portal context for '${VERSION}' (baked into PCR0):
  portal     : ${PORTAL_ADDRESS}
  l2 token   : ${L2_TOKEN_ADDRESS}
  l1 chain   : ${L1_CHAIN_ID}
  rollup ver : ${ROLLUP_VERSION}
  image      : ${IMAGE_URI}
  proxy image: ${PROXY_IMAGE_URI}
EOF

# ---------- Build images (portal context -> PCR0) + push to ECR ----------

if [ "$need_build" = true ]; then
  log "== Build enclave image =="
  "${REPO_ROOT}/enclave/build.sh"

  log "== Build proxy image =="
  docker build -f "${REPO_ROOT}/yarn-project/tee-proxy/Dockerfile" \
    -t oxide-tee-proxy:latest "${REPO_ROOT}"

  # Push each image only if its immutable tag isn't already present, so a resume after a partial
  # prior push (one image landed, the other didn't) completes the missing half instead of failing on
  # the immutable-tag overwrite.
  log "== Push images to ECR (${TAG}) =="
  with_retry ecr_login
  if [ "$tee_exists" = true ]; then
    log "  tee image ${TAG} already in ECR; skipping push."
  else
    docker tag oxide-tee-enclave:latest "$IMAGE_URI"
    with_retry docker push "$IMAGE_URI"
  fi
  if [ "$proxy_exists" = true ]; then
    log "  proxy image ${TAG} already in ECR; skipping push."
  else
    docker tag oxide-tee-proxy:latest "$PROXY_IMAGE_URI"
    with_retry docker push "$PROXY_IMAGE_URI"
  fi
else
  log "== Images for ${TAG} already in ECR — reusing (immutable tags; skip build/push) =="
fi

# ---------- Launch or reuse the per-version host ----------

NAME_TAG="oxide-tee-${ENV_NAME}-${VERSION}-host"

discover_running_host() {
  local ids
  ids="$(aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=${NAME_TAG}" "Name=instance-state-name,Values=running" \
    --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null || true)"
  [ -n "$ids" ] && [ "$ids" != "None" ] && printf '%s' "$ids" | awk '{print $1}'
}

# The SSM agent comes online seconds after boot, but the launch-template user-data installs docker +
# nitro-cli + the allocator over the following ~minute. Wait for that provisioning to finish
# (cloud-init done + both tools present) before staging, or host_stage hits "docker: command not found".
wait_host_provisioned() {
  local id="$1" cmd status
  cmd="$(aws ssm send-command --instance-ids "$id" \
    --document-name AWS-RunShellScript --timeout-seconds 600 \
    --parameters 'commands=["cloud-init status --wait >/dev/null 2>&1 || true","command -v docker","command -v nitro-cli"]' \
    --query Command.CommandId --output text)"
  for _ in $(seq 1 60); do
    status="$(aws ssm get-command-invocation --command-id "$cmd" --instance-id "$id" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) return 0 ;;
      Failed|TimedOut|Cancelled) return 1 ;;
    esac
    sleep 10
  done
  return 1
}

INSTANCE_ID="$(discover_running_host || true)"
if [ -z "$INSTANCE_ID" ]; then
  log "No running host tagged ${NAME_TAG}; launching from template ${LAUNCH_TEMPLATE_ID}..."
  INSTANCE_ID="$(aws ec2 run-instances \
    --launch-template "LaunchTemplateId=${LAUNCH_TEMPLATE_ID}" \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${NAME_TAG}},{Key=oxide:tier,Value=tee-host}]" \
    --query 'Instances[0].InstanceId' --output text)"
  log "  launched ${INSTANCE_ID}; waiting for running + SSM registration..."
  aws ec2 wait instance-running --instance-ids "$INSTANCE_ID"
  ssm_online=
  for _ in $(seq 1 60); do
    ping="$(aws ssm describe-instance-information \
      --filters "Key=InstanceIds,Values=${INSTANCE_ID}" \
      --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)"
    if [ "$ping" = "Online" ]; then ssm_online=1; break; fi
    sleep 10
  done
  [ -n "$ssm_online" ] || die "instance ${INSTANCE_ID} never registered with SSM (PingStatus != Online)."
else
  log "Reusing running host ${INSTANCE_ID} (${NAME_TAG})."
fi

PUBLIC_IP="$(oxide::discover_public_ip "$INSTANCE_ID")"
[ -n "$PUBLIC_IP" ] && [ "$PUBLIC_IP" != None ] || die "instance ${INSTANCE_ID} has no public IP."
log "  host ${INSTANCE_ID} ip=${PUBLIC_IP}"

log "Waiting for host provisioning (cloud-init + docker + nitro-cli)..."
wait_host_provisioned "$INSTANCE_ID" \
  || die "host ${INSTANCE_ID} did not finish provisioning (cloud-init/docker/nitro-cli) in time."

# ---------- Stage on the host over SSM (builds the EIF, returns PCR0) ----------

log "== Stage on the Nitro host via SSM =="
host_out="$(oxide::ssm_run_host_stage "$INSTANCE_ID" "$IMAGE_URI" "$PROXY_IMAGE_URI" "deploy ${VERSION} ${TAG}")"
payload="$(oxide::parse_host_deploy "$host_out")"
PCR0="$(printf '%s' "$payload" | jq -r .pcr0)"
EIF_SHA="$(printf '%s' "$payload" | jq -r .eifSha256)"
[ -n "$PCR0" ] && [ "$PCR0" != null ] || die "host staging did not return a PCR0."

# ---------- External /health gate ----------

ENCLAVE_URL="http://${PUBLIC_IP}:${PROXY_HTTP_PORT}/rpc"
HEALTH="http://${PUBLIC_IP}:${PROXY_HTTP_PORT}/health"
log "== External /health (${HEALTH}) =="
ok=
for _ in $(seq 1 60); do
  if curl -sf "$HEALTH" | grep -q OK; then ok=1; break; fi
  sleep 5
done
[ -n "$ok" ] || die "/health on ${HEALTH} never returned OK."

# ---------- Emit the result as JSON (the only stdout write) ----------

jq -nc \
  --arg pcr0 "$PCR0" \
  --arg enclaveUrl "$ENCLAVE_URL" \
  --arg eifSha256 "$EIF_SHA" \
  --arg instanceId "$INSTANCE_ID" \
  '{pcr0:$pcr0, enclaveUrl:$enclaveUrl, eifSha256:$eifSha256, instanceId:$instanceId}'
