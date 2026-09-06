#!/usr/bin/env bash
#
# Genuinely-shell half of the per-version relayer step (steps/relayer.ts wraps this). Builds the
# relayer image, pushes it to ECR under tag <deployment-env>-<version>-<gitshort>, launches-or-reuses the
# version's relayer host (`oxide-relayer-<deployment-env>-<version>-host`), and stages + starts the oxide-relayer
# unit on it over SSM. One host per version, so relayers for two versions run side by side during a
# migration; the version teardown terminates the host. The host is egress-only — no EIP, no ports.
#
# All inputs arrive via env (the TS step resolves them from SSM + Secrets Manager); diagnostics go to
# stderr. Inputs:
#   DEPLOYMENT_ENV_NAME                env name (default dev)
#   VERSION                 the per-version slot id (e.g. v4)
#   RELAYER_SERVICE_URI     ECR repo URI for the relayer image
#   LAUNCH_TEMPLATE_ID      relayer-host launch template
#   FORCE                   "true" rebuilds + re-pushes under a fresh tag
#
# relayer env (written into /etc/default/oxide-relayer):
#   OXIDE_DEPLOYMENT_ENV_MANIFEST_URL OXIDE_VERSION READ_L1_RPC_URL AZTEC_NODE_URL L1_PRIVATE_KEY
#   [AZTEC_NODE_API_KEY]
#   OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER
#   [OXIDE_RELAYER_STATE_PATH] [OXIDE_RELAYER_PROVER_NODE_URL]
#   plus the optional OXIDE_RELAYER_* tuning passthroughs below.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

log() { echo "$*" >&2; }
die() { echo "ERROR: $*" >&2; exit 1; }

# Run a command, retrying on failure with bounded backoff. ECR login + pushes
# traverse the network, so a transient blip is retried rather than aborting.
with_retry() {
  local -r delays=(5 15 45)
  local -r attempts=$((${#delays[@]} + 1))
  local n=1
  while true; do
    if "$@"; then return 0; fi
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
  aws ecr get-login-password | docker login --username AWS --password-stdin "${RELAYER_SERVICE_URI%%/*}"
}

for var in VERSION RELAYER_SERVICE_URI LAUNCH_TEMPLATE_ID \
  OXIDE_DEPLOYMENT_ENV_MANIFEST_URL READ_L1_RPC_URL AZTEC_NODE_URL L1_PRIVATE_KEY \
  OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER; do
  [ -n "${!var:-}" ] || die "relayer-stage: missing required env ${var}."
done
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

# ---------- ECR image URI ----------

# Tag by deployment env + version + commit. Same inputs ⇒ same tag ⇒ reuse (the build is deterministic).
# FORCE pushes under a fresh tag rather than failing on the immutable-tag overwrite.
TAG="${DEPLOYMENT_ENV_NAME}-${VERSION}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
RELAYER_REPO="${RELAYER_SERVICE_URI##*/}"

ecr_tag_exists() { aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" >/dev/null 2>&1; }

relayer_exists=false
if ecr_tag_exists "$RELAYER_REPO" "$TAG"; then relayer_exists=true; fi
if [ "$FORCE" = true ] && [ "$relayer_exists" = true ]; then
  TAG="${TAG}-$(date +%s)"
  relayer_exists=false
  log "Relayer image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
fi
IMAGE_URI="${RELAYER_SERVICE_URI}:${TAG}"

# ---------- Build + push (plain docker image, no nitro/EIF) ----------

# Source-epoch stamps deterministic mtimes so two builds of the same commit match.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

if [ "$relayer_exists" = true ]; then
  log "Relayer image ${TAG} already in ECR; skipping build + push."
else
  for artifact in \
    noir-projects/frozen_notes_refund/target/frozen_notes_refund.json \
    noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json \
    noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json; do
    [ -f "${REPO_ROOT}/${artifact}" ] || die "relayer image requires ${artifact}; run deploy/build.sh first."
  done

  log "== Build relayer image =="
  docker build --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    -f "${REPO_ROOT}/yarn-project/oxide-relayer/Dockerfile" \
    -t oxide-relayer:latest "${REPO_ROOT}"

  log "== Push image to ECR (${TAG}) =="
  with_retry ecr_login
  docker tag oxide-relayer:latest "$IMAGE_URI"
  with_retry docker push "$IMAGE_URI"
fi

# ---------- Launch or reuse the per-version relayer host ----------

NAME_TAG="oxide-relayer-${DEPLOYMENT_ENV_NAME}-${VERSION}-host"

discover_running_host() {
  local ids
  ids="$(aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=${NAME_TAG}" "Name=instance-state-name,Values=running" \
    --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null || true)"
  [ -n "$ids" ] && [ "$ids" != "None" ] && printf '%s' "$ids" | awk '{print $1}'
}

# The launch-template user-data installs docker over the first ~minute; wait for
# cloud-init + docker before staging or host_stage hits "docker: not found".
wait_host_provisioned() {
  local id="$1" cmd status
  cmd="$(aws ssm send-command --instance-ids "$id" \
    --document-name AWS-RunShellScript --timeout-seconds 600 \
    --parameters 'commands=["cloud-init status --wait >/dev/null 2>&1 || true","command -v docker"]' \
    --query Command.CommandId --output text)"
  for _ in $(seq 1 60); do
    status="$(aws ssm get-command-invocation --command-id "$cmd" --instance-id "$id" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) return 0 ;;
      Failed | TimedOut | Cancelled) return 1 ;;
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
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${NAME_TAG}},{Key=oxide:tier,Value=relayer-host}]" \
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

log "Waiting for host provisioning (cloud-init + docker)..."
wait_host_provisioned "$INSTANCE_ID" \
  || die "host ${INSTANCE_ID} did not finish provisioning (cloud-init/docker) in time."

# ---------- Build the relayer env body ----------

# A plain assignment: `{portal}` inside a `${VAR:-default}` ends the expansion at its first `}`.
relayer_state_path="${OXIDE_RELAYER_STATE_PATH:-}"
[ -n "$relayer_state_path" ] || relayer_state_path='/var/lib/oxide-relayer/oxide-relayer-{portal}.sqlite3'
relayer_env="$(cat <<EOF
OXIDE_DEPLOYMENT_ENV_MANIFEST_URL=${OXIDE_DEPLOYMENT_ENV_MANIFEST_URL}
OXIDE_VERSION=${VERSION}
READ_L1_RPC_URL=${READ_L1_RPC_URL}
AZTEC_NODE_URL=${AZTEC_NODE_URL}
L1_PRIVATE_KEY=${L1_PRIVATE_KEY}
OXIDE_RELAYER_SIGNER=${OXIDE_RELAYER_SIGNER:-env}
OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER=${OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER}
OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER=${OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER}
OXIDE_RELAYER_STATE_PATH=${relayer_state_path}
OXIDE_RELAYER_WORKER_ID=${OXIDE_RELAYER_WORKER_ID:-${DEPLOYMENT_ENV_NAME}-${VERSION}}
OXIDE_HOST_LOG_GROUP=/oxide/${DEPLOYMENT_ENV_NAME}/relayer
OXIDE_HOST_LOG_STREAM=${VERSION}
EOF
)"
for optional in \
  AZTEC_NODE_API_KEY \
  OXIDE_RELAYER_MODES \
  OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE \
  OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI \
  OXIDE_RELAYER_PROVER_NODE_URL \
  OXIDE_RELAYER_OPERATION_EXECUTOR \
  OXIDE_RELAYER_REWARD_RECEIVER \
  OXIDE_RELAYER_MIN_PROFIT \
  OXIDE_RELAYER_ALLOW_UNPROFITABLE \
  OXIDE_RELAYER_RESOLVER_SCOPE \
  OXIDE_RELAYER_RESOLVER_ALLOWLIST \
  OXIDE_RELAYER_LEASE_TTL_MS \
  OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS \
  OXIDE_RELAYER_L1_OPERATIONS_POLL_INTERVAL_MS \
  OXIDE_RELAYER_L1_OPERATIONS_RETRY_BACKOFF_MS \
  OXIDE_RELAYER_L1_OPERATIONS_MAX_RETRIES \
  OXIDE_RELAYER_SWEEP_RETRY_BACKOFF_MS \
  OXIDE_RELAYER_WITHDRAWAL_START_CHECKPOINT \
  OXIDE_RELAYER_WITHDRAWAL_MAX_RETRIES \
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT \
  DISABLE_SUBMISSION; do
  if [ -n "${!optional:-}" ]; then
    relayer_env="${relayer_env}
${optional}=${!optional}"
  fi
done

# ---------- Stage over SSM (egress-only: no health port) ----------

log "== Stage relayer on ${INSTANCE_ID} (start now) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-relayer "$IMAGE_URI" \
  "$relayer_env" true "" "stage relayer ${VERSION} ${TAG}"

log "Done. host=${INSTANCE_ID} tag=${TAG} version=${VERSION}"
