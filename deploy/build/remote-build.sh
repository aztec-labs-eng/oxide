#!/usr/bin/env bash
# The laptop half of `oxide build --remote`: request one EC2 builder with plain AWS CLI calls, ship
# deploy/build/remote/builder.sh to it over SSM, stream its output back through the SSM CloudWatch
# log group, verify every image landed in ECR, and terminate the instance. The builder is a throwaway
# amd64 machine — builds run native instead of emulated, on as many cores as the type buys.
#
# Required env (from remote_build.ts): ENV_NAME, GIT_SHA, EXPECTED_DIGEST, IMAGES_SPEC (name=uri,…),
# IMAGE_DOCKERFILES_SPEC (name=repo-relative-path,…), BUILD_TEE_BASE, TEE_CACHE_URI,
# HOST_ARTIFACTS_CACHE_URI,
# OXIDE_BUILDER_INSTANCE_PROFILE (a pre-provisioned instance profile: SSM core, the token parameter
# read+delete, ECR push to the target repos, CloudWatch log delivery).
#
# Tunables: OXIDE_BUILDER_INSTANCE_TYPE (default c7i.4xlarge), OXIDE_BUILDER_AMI (default: account
# substrate parameter, with stock Ubuntu 24.04 as recovery), OXIDE_BUILDER_DISK_GB (default 200),
# OXIDE_BUILDER_DISK_THROUGHPUT (default 1000 MiB/s), OXIDE_BUILDER_SPOT (default false),
# OXIDE_BUILDER_KEEP (default false: terminate on exit), OXIDE_BUILDER_TIMEOUT_MINUTES (default 120),
# OXIDE_AZTEC_VERSION / OXIDE_FOUNDRY_VERSION (defaults must track .github/workflows/deploy.yml).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

for var in ENV_NAME GIT_SHA EXPECTED_DIGEST BUILD_TEE_BASE TEE_CACHE_URI HOST_ARTIFACTS_CACHE_URI OXIDE_BUILDER_INSTANCE_PROFILE; do
  [ -n "${!var:-}" ] || oxide::die "remote-build: missing required env ${var}."
done
[ "${IMAGES_SPEC+x}" = x ] || oxide::die "remote-build: missing required env IMAGES_SPEC."
[ "${IMAGE_DOCKERFILES_SPEC+x}" = x ] || oxide::die "remote-build: missing required env IMAGE_DOCKERFILES_SPEC."
case "$BUILD_TEE_BASE" in true | false) ;; *) oxide::die "BUILD_TEE_BASE must be true or false." ;; esac
command -v aws >/dev/null 2>&1 || oxide::die "aws not found on PATH."
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

INSTANCE_TYPE="${OXIDE_BUILDER_INSTANCE_TYPE:-c7i.4xlarge}"
DISK_GB="${OXIDE_BUILDER_DISK_GB:-200}"
DISK_IOPS="${OXIDE_BUILDER_DISK_IOPS:-16000}"
DISK_THROUGHPUT="${OXIDE_BUILDER_DISK_THROUGHPUT:-1000}"
SPOT="${OXIDE_BUILDER_SPOT:-false}"
KEEP="${OXIDE_BUILDER_KEEP:-false}"
TIMEOUT_MINUTES="${OXIDE_BUILDER_TIMEOUT_MINUTES:-120}"
AZTEC_VERSION="${OXIDE_AZTEC_VERSION:-5.2.0}"
FOUNDRY_VERSION="${OXIDE_FOUNDRY_VERSION:-v1.4.1}"
SSM_LOG_GROUP="/aws/ssm/AWS-RunShellScript"

# Content-addressed idempotence: when every image for the digest is already in ECR there is nothing
# for a builder to do, so a re-run (an env apply resume, a repeated node) launches no instance.
MISSING_PAIRS=()
IFS=',' read -r -a pairs <<<"$IMAGES_SPEC"
for pair in "${pairs[@]}"; do
  uri="${pair#*=}"
  if [ "${FORCE:-false}" = true ] || ! oxide::ecr_tag_exists "${uri##*/}" "$EXPECTED_DIGEST"; then
    MISSING_PAIRS+=("$pair")
  fi
done
MISSING_IMAGES_SPEC="$(IFS=,; printf '%s' "${MISSING_PAIRS[*]}")"
TEE_CACHE_TAG="buildcache-v1-${EXPECTED_DIGEST}"
TEE_CACHE_PRESENT=true
if [ "$BUILD_TEE_BASE" = true ]; then
  TEE_CACHE_PRESENT=false
  oxide::ecr_tag_exists "${TEE_CACHE_URI##*/}" "$TEE_CACHE_TAG" && TEE_CACHE_PRESENT=true
fi
if [ "${#MISSING_PAIRS[@]}" -eq 0 ] && [ "$TEE_CACHE_PRESENT" = true ] && [ "${FORCE:-false}" != true ]; then
  oxide::log "All images and the TEE source cache for ${EXPECTED_DIGEST} already exist — nothing to build."
  exit 0
fi

for t in jq git; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done
oxide::require_packages_token

# The builder clones from GitHub over https; derive the URL from origin so forks keep working.
ORIGIN="$(git -C "$REPO_ROOT" config --get remote.origin.url)"
case "$ORIGIN" in
  git@github.com:*) REPO_HTTPS_URL="https://github.com/${ORIGIN#git@github.com:}" ;;
  https://github.com/*) REPO_HTTPS_URL="$ORIGIN" ;;
  *) oxide::die "origin '${ORIGIN}' is not a github.com remote." ;;
esac
REPO_HTTPS_URL="${REPO_HTTPS_URL%.git}.git"

# The builder's first act is `git fetch origin <sha>`; run the same fetch here so an unpushed commit
# fails in seconds on this side, not minutes later inside the instance. Near-free: the objects are
# already local, so the negotiation transfers nothing.
git -C "$REPO_ROOT" fetch -q origin "$GIT_SHA" 2>/dev/null \
  || oxide::die "commit ${GIT_SHA} is not on origin — push it first."

AMI="${OXIDE_BUILDER_AMI:-}"
if [ -z "$AMI" ]; then
  AMI="$(aws ssm get-parameter --name /oxide/substrate/remote-builder/ami-id \
    --query Parameter.Value --output text 2>/dev/null || true)"
fi
if [[ ! "$AMI" =~ ^ami-[0-9a-f]+$ ]]; then
  AMI="$(aws ssm get-parameter \
    --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
    --query Parameter.Value --output text)"
  oxide::log "No published remote-builder AMI; using the stock-Ubuntu recovery path (${AMI})."
else
  oxide::log "Using published remote-builder AMI ${AMI}."
fi

SHORT_SHA="${GIT_SHA:0:7}"
# Same-commit builds may overlap (two deployers or a retry before cleanup). Give each handoff its own
# parameter so one process can never delete the token while another builder is still checking out.
RUN_ID="${SHORT_SHA}-$(date +%s)-$$"
TOKEN_PARAM="/oxide/${ENV_NAME}/builder/${RUN_ID}/github-token"

INSTANCE_ID=""
TAIL_PID=""
stop_tail() {
  [ -n "$TAIL_PID" ] || return 0
  pkill -P "$TAIL_PID" 2>/dev/null || true
  kill "$TAIL_PID" 2>/dev/null || true
  TAIL_PID=""
}
cleanup() {
  stop_tail
  aws ssm delete-parameter --name "$TOKEN_PARAM" >/dev/null 2>&1 || true
  if [ -n "$INSTANCE_ID" ]; then
    if [ "$KEEP" = true ]; then
      oxide::log "OXIDE_BUILDER_KEEP=true — leaving ${INSTANCE_ID} running (it self-terminates on its shutdown fuse)."
    else
      oxide::log "Terminating builder ${INSTANCE_ID}."
      aws ec2 terminate-instances --instance-ids "$INSTANCE_ID" >/dev/null 2>&1 || true
    fi
  fi
}
trap cleanup EXIT

oxide::log "== Token handoff (SSM ${TOKEN_PARAM}) =="
aws ssm put-parameter --name "$TOKEN_PARAM" --type SecureString --overwrite \
  --value "$GITHUB_PACKAGES_TOKEN" >/dev/null

oxide::log "== Request builder (${INSTANCE_TYPE}, ${DISK_GB}GB, ${DISK_IOPS} IOPS, ${DISK_THROUGHPUT}MiB/s, spot=${SPOT}) =="
MARKET_ARGS=()
if [ "$SPOT" = true ]; then
  MARKET_ARGS=(--instance-market-options '{"MarketType":"spot","SpotOptions":{"SpotInstanceType":"one-time"}}')
fi
# The shutdown fuse self-terminates a leaked builder (laptop killed mid-run) once the timeout plus
# slack passes; shutdown-behavior terminate makes the fuse a real terminate, not a stop.
FUSE_MINUTES=$((TIMEOUT_MINUTES + 30))
INSTANCE_ID="$(aws ec2 run-instances \
  --image-id "$AMI" \
  --instance-type "$INSTANCE_TYPE" \
  --iam-instance-profile "Name=${OXIDE_BUILDER_INSTANCE_PROFILE}" \
  --instance-initiated-shutdown-behavior terminate \
  --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":${DISK_GB},\"VolumeType\":\"gp3\",\"Iops\":${DISK_IOPS},\"Throughput\":${DISK_THROUGHPUT},\"DeleteOnTermination\":true}}]" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=oxide-builder-${ENV_NAME}-${SHORT_SHA}},{Key=oxide:role,Value=builder}]" \
  --user-data "#!/bin/bash
shutdown -h +${FUSE_MINUTES}" \
  ${MARKET_ARGS[@]+"${MARKET_ARGS[@]}"} \
  --count 1 \
  --query 'Instances[0].InstanceId' --output text)"
oxide::log "  instance: ${INSTANCE_ID}"

aws ec2 wait instance-running --instance-ids "$INSTANCE_ID"
oxide::log "  running; waiting for the SSM agent"
for _ in $(seq 1 60); do
  ping="$(aws ssm describe-instance-information \
    --filters "Key=InstanceIds,Values=${INSTANCE_ID}" \
    --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || echo None)"
  [ "$ping" = Online ] && break
  sleep 5
done
[ "$ping" = Online ] || oxide::die "builder ${INSTANCE_ID} never registered with SSM (last ping: ${ping})."

oxide::log "== Ship the build =="
BUILDER_B64="$(oxide::b64_oneline <"${SCRIPT_DIR}/remote/builder.sh")"
TOOLCHAIN_B64="$(oxide::b64_oneline <"${SCRIPT_DIR}/remote/toolchain.sh")"
WRAPPER="$(cat <<WRAP
set -euo pipefail
WORK="\$(mktemp -d)"
trap 'rm -rf "\$WORK"' EXIT
printf '%s' '${BUILDER_B64}' | base64 -d > "\$WORK/builder.sh"
printf '%s' '${TOOLCHAIN_B64}' | base64 -d > "\$WORK/toolchain.sh"
AWS_DEFAULT_REGION='${AWS_DEFAULT_REGION}' \
  GIT_SHA='${GIT_SHA}' EXPECTED_DIGEST='${EXPECTED_DIGEST}' REPO_HTTPS_URL='${REPO_HTTPS_URL}' \
  ENV_NAME='${ENV_NAME}' TOKEN_PARAM='${TOKEN_PARAM}' IMAGES_SPEC='${IMAGES_SPEC}' \
  IMAGE_DOCKERFILES_SPEC='${IMAGE_DOCKERFILES_SPEC}' BUILD_TEE_BASE='${BUILD_TEE_BASE}' \
  MISSING_IMAGES_SPEC='${MISSING_IMAGES_SPEC}' TEE_CACHE_URI='${TEE_CACHE_URI}' \
  HOST_ARTIFACTS_CACHE_URI='${HOST_ARTIFACTS_CACHE_URI}' \
  AZTEC_VERSION='${AZTEC_VERSION}' FOUNDRY_VERSION='${FOUNDRY_VERSION}' \
  TOOLCHAIN_SCRIPT="\$WORK/toolchain.sh" \
  bash "\$WORK/builder.sh"
WRAP
)"
CMD_ID="$(aws ssm send-command \
  --document-name AWS-RunShellScript \
  --instance-ids "$INSTANCE_ID" \
  --comment "oxide remote build ${ENV_NAME} ${SHORT_SHA}" \
  --cloud-watch-output-config CloudWatchOutputEnabled=true \
  --timeout-seconds 600 \
  --parameters "$(jq -n --arg c "$WRAPPER" --arg t "$((TIMEOUT_MINUTES * 60))" \
    '{commands:[("bash -c " + ($c | @sh))], executionTimeout:[$t]}')" \
  --query Command.CommandId --output text)"
oxide::log "  command: ${CMD_ID}"

# Stream the builder's output. SSM flushes to CloudWatch in near-real-time chunks; the group and
# streams appear shortly after the command starts, so keep retrying the tail until then.
(
  until aws logs tail "$SSM_LOG_GROUP" \
    --log-stream-name-prefix "${CMD_ID}/${INSTANCE_ID}" --follow --format short 2>/dev/null; do
    sleep 5
  done
) &
TAIL_PID=$!

STATUS=Pending
DEADLINE=$((SECONDS + TIMEOUT_MINUTES * 60 + 300))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  STATUS="$(aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
    --query Status --output text 2>/dev/null || echo Pending)"
  case "$STATUS" in Success | Failed | Cancelled | TimedOut) break ;; esac
  sleep 15
done
stop_tail

if [ "$STATUS" != Success ]; then
  oxide::log "== Builder command ${CMD_ID} finished ${STATUS}; last stderr: =="
  aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
    --query StandardErrorContent --output text >&2 || true
  oxide::die "remote build ${STATUS}."
fi

oxide::log "== Verify images in ECR =="
IFS=',' read -r -a pairs <<<"$IMAGES_SPEC"
for pair in "${pairs[@]}"; do
  name="${pair%%=*}"
  uri="${pair#*=}"
  oxide::ecr_tag_exists "${uri##*/}" "$EXPECTED_DIGEST" \
    || oxide::die "builder reported success but ${uri}:${EXPECTED_DIGEST} is not in ECR."
  oxide::log "  ${name}: ${uri}:${EXPECTED_DIGEST}"
done
oxide::log "Remote build complete for ${EXPECTED_DIGEST}. Deploys will find every image already pushed."
