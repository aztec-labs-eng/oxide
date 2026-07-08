#!/usr/bin/env bash
#
# Per-env staging of the off-chain services (account-service, resolver-service, relayer).
# Builds service images, pushes them to ECR under tag <env>-<gitshort>,
# launches-or-reuses the shared (non-Nitro) service host, associates the host's
# stable EIP, and stages each service over SSM. account-service is reached at the
# EIP directly on its port, resolver-service via CloudFront (pointed at the host's
# public DNS) for HTTPS, and relayer is egress-only. The host registers nowhere —
# no load balancer. account-service public on the EIP is a testnet-only posture:
# it verifies nothing and its signatures cost nothing on Sepolia.
#
# account-service starts at env time (its env is fully known). resolver-service
# and relayer can only START once a version supplies their version-specific
# blocks — so they are staged disabled here and a later per-version step re-runs
# this with RESOLVER_START=true / RELAYER_START=true and the matching env present.
#
# All inputs arrive via env (the operator / TS step resolves them from SSM +
# Secrets Manager); diagnostics go to stderr. Inputs:
#   ENV_NAME                     env name (default dev)
#   ACCOUNT_SERVICE_URI RESOLVER_SERVICE_URI RELAYER_SERVICE_URI   ECR repo URIs
#   LAUNCH_TEMPLATE_ID           service-host launch template
#   EIP_ALLOCATION_ID            allocation ID of the host's stable EIP (associated to the instance)
#   FORCE                        "true" rebuilds + re-pushes under a fresh tag
#
# account-service env (written into /etc/default/oxide-account-service):
#   OXIDE_ACCOUNT_HTTP_PORT OXIDE_ACCOUNT_CHAIN_ID OXIDE_ACCOUNT_L1_RPC_URL
#   OXIDE_ACCOUNT_REGISTRY OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY OXIDE_ACCOUNT_FACTORY
#   Pimlico mode: OXIDE_ACCOUNT_PIMLICO_API_KEY [OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID]
#   self mode: OXIDE_ACCOUNT_PAYMASTER OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY
#              OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY
#
# resolver-service env (only the version-independent half is required here; the
# SIPABroadcaster block arrives with RESOLVER_START=true):
#   OXIDE_RESOLVER_HTTP_PORT OXIDE_RESOLVER_PRIVATE_KEY OXIDE_RESOLVER_REGISTRY_ADDRESS
#   OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS OXIDE_RESOLVER_DATA_DIR
#   RESOLVER_START=true adds: OXIDE_RESOLVER_AZTEC_NODE_URL OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS
#     OXIDE_RESOLVER_L2_ACCOUNT_SECRET OXIDE_RESOLVER_L2_ACCOUNT_SALT OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS
#
# relayer env is written in minimal disabled form at env time. RELAYER_START=true adds:
#   OXIDE_ENV_REGISTRY_URL OXIDE_VERSION L1_RPC_URL AZTEC_NODE_URL L1_PRIVATE_KEY
#   OXIDE_RELAYER_SUBSIDY_MANAGER OXIDE_RELAYER_STATE_PATH [OXIDE_RELAYER_PROVER_NODE_URL]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

ENV_NAME="${ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
RESOLVER_START="${RESOLVER_START:-false}"
RELAYER_START="${RELAYER_START:-false}"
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
  aws ecr get-login-password | docker login --username AWS --password-stdin "${ACCOUNT_SERVICE_URI%%/*}"
}

for var in ACCOUNT_SERVICE_URI RESOLVER_SERVICE_URI RELAYER_SERVICE_URI LAUNCH_TEMPLATE_ID EIP_ALLOCATION_ID; do
  [ -n "${!var:-}" ] || die "env-services-stage: missing required env ${var}."
done
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

# ---------- ECR image URIs ----------

# Tag by env + commit. Same inputs ⇒ same tag ⇒ reuse (the build is
# deterministic). FORCE pushes under a fresh tag rather than failing on the
# immutable-tag overwrite.
TAG="${ENV_NAME}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
ACCOUNT_REPO="${ACCOUNT_SERVICE_URI##*/}"
RESOLVER_REPO="${RESOLVER_SERVICE_URI##*/}"
RELAYER_REPO="${RELAYER_SERVICE_URI##*/}"

ecr_tag_exists() { aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" >/dev/null 2>&1; }

account_exists=false
resolver_exists=false
relayer_exists=false
if ecr_tag_exists "$ACCOUNT_REPO" "$TAG"; then account_exists=true; fi
if ecr_tag_exists "$RESOLVER_REPO" "$TAG"; then resolver_exists=true; fi
if ecr_tag_exists "$RELAYER_REPO" "$TAG"; then relayer_exists=true; fi

if [ "$FORCE" = true ] && { [ "$account_exists" = true ] || [ "$resolver_exists" = true ] || [ "$relayer_exists" = true ]; }; then
  TAG="${TAG}-$(date +%s)"
  account_exists=false
  resolver_exists=false
  relayer_exists=false
  log "At least one service image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
fi

ACCOUNT_IMAGE_URI="${ACCOUNT_SERVICE_URI}:${TAG}"
RESOLVER_IMAGE_URI="${RESOLVER_SERVICE_URI}:${TAG}"
RELAYER_IMAGE_URI="${RELAYER_SERVICE_URI}:${TAG}"

# ---------- Build + push (plain docker images, no nitro/EIF) ----------

# Source-epoch stamps deterministic mtimes so two builds of the same commit match.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

build_account=true
[ "$account_exists" = true ] && build_account=false
build_resolver=true
[ "$resolver_exists" = true ] && build_resolver=false
build_relayer=true
[ "$relayer_exists" = true ] && build_relayer=false

if [ "$build_relayer" = true ]; then
  for artifact in \
    noir-projects/frozen_notes_refund/target/frozen_notes_refund.json \
    noir-projects/frozen_deposit_refund/target/frozen_deposit_refund.json \
    noir-projects/unprocessed_deposit_refund/target/unprocessed_deposit_refund.json; do
    [ -f "${REPO_ROOT}/${artifact}" ] || die "relayer image requires ${artifact}; run deploy/build.sh first."
  done
fi

if [ "$build_account" = true ]; then
  log "== Build account-service image =="
  docker build --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    -f "${REPO_ROOT}/yarn-project/account-service/Dockerfile" \
    -t oxide-account-service:latest "${REPO_ROOT}"
fi
if [ "$build_resolver" = true ]; then
  log "== Build resolver-service image =="
  docker build --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    -f "${REPO_ROOT}/yarn-project/resolver-service/Dockerfile" \
    -t oxide-resolver-service:latest "${REPO_ROOT}"
fi
if [ "$build_relayer" = true ]; then
  log "== Build relayer image =="
  docker build --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}" \
    -f "${REPO_ROOT}/yarn-project/oxide-relayer/Dockerfile" \
    -t oxide-relayer:latest "${REPO_ROOT}"
fi

if [ "$build_account" = true ] || [ "$build_resolver" = true ] || [ "$build_relayer" = true ]; then
  log "== Push images to ECR (${TAG}) =="
  with_retry ecr_login
fi
if [ "$account_exists" = true ]; then
  log "  account-service ${TAG} already in ECR; skipping push."
else
  docker tag oxide-account-service:latest "$ACCOUNT_IMAGE_URI"
  with_retry docker push "$ACCOUNT_IMAGE_URI"
fi
if [ "$resolver_exists" = true ]; then
  log "  resolver-service ${TAG} already in ECR; skipping push."
else
  docker tag oxide-resolver-service:latest "$RESOLVER_IMAGE_URI"
  with_retry docker push "$RESOLVER_IMAGE_URI"
fi
if [ "$relayer_exists" = true ]; then
  log "  relayer ${TAG} already in ECR; skipping push."
else
  docker tag oxide-relayer:latest "$RELAYER_IMAGE_URI"
  with_retry docker push "$RELAYER_IMAGE_URI"
fi

# ---------- Launch or reuse the service host ----------

NAME_TAG="oxide-svc-${ENV_NAME}-host"

discover_running_host() {
  local ids
  ids="$(aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=${NAME_TAG}" "Name=instance-state-name,Values=running" \
    --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null || true)"
  [ -n "$ids" ] && [ "$ids" != "None" ] && printf '%s' "$ids" | awk '{print $1}'
}

# The launch-template user-data installs docker + node over the first ~minute;
# wait for cloud-init + docker before staging or host_stage hits "docker: not found".
wait_host_provisioned() {
  local id="$1" cmd status
  cmd="$(aws ssm send-command --instance-ids "$id" \
    --document-name AWS-RunShellScript --timeout-seconds 600 \
    --parameters 'commands=["cloud-init status --wait >/dev/null 2>&1 || true","command -v docker","command -v node"]' \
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
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${NAME_TAG}},{Key=oxide:tier,Value=svc-host}]" \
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

# Bind the stable EIP to the host (fresh-launch and reuse alike). account-service
# is reached at this IP; --allow-reassociation makes a re-run idempotent and moves
# the EIP if a prior host was replaced.
log "== Associate EIP ${EIP_ALLOCATION_ID} -> ${INSTANCE_ID} =="
aws ec2 associate-address --instance-id "$INSTANCE_ID" \
  --allocation-id "$EIP_ALLOCATION_ID" --allow-reassociation >/dev/null

log "Waiting for host provisioning (cloud-init + docker + node)..."
wait_host_provisioned "$INSTANCE_ID" \
  || die "host ${INSTANCE_ID} did not finish provisioning (cloud-init/docker/node) in time."

# ---------- Build the per-service env bodies ----------

# account-service: every value is known at env time.
ACCOUNT_PORT="${OXIDE_ACCOUNT_HTTP_PORT:-8082}"
account_env="$(cat <<EOF
OXIDE_ACCOUNT_HTTP_HOST=0.0.0.0
OXIDE_ACCOUNT_HTTP_PORT=${ACCOUNT_PORT}
OXIDE_ACCOUNT_CHAIN_ID=${OXIDE_ACCOUNT_CHAIN_ID:?OXIDE_ACCOUNT_CHAIN_ID required}
OXIDE_ACCOUNT_L1_RPC_URL=${OXIDE_ACCOUNT_L1_RPC_URL:?OXIDE_ACCOUNT_L1_RPC_URL required}
OXIDE_ACCOUNT_REGISTRY=${OXIDE_ACCOUNT_REGISTRY:?OXIDE_ACCOUNT_REGISTRY required}
OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY=${OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY:?OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY required}
OXIDE_ACCOUNT_FACTORY=${OXIDE_ACCOUNT_FACTORY:?OXIDE_ACCOUNT_FACTORY required}
EOF
)"
if [ -n "${OXIDE_ACCOUNT_PIMLICO_API_KEY:-}" ]; then
  account_env="$(cat <<EOF
${account_env}
OXIDE_ACCOUNT_PIMLICO_API_KEY=${OXIDE_ACCOUNT_PIMLICO_API_KEY}
EOF
)"
  if [ -n "${OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID:-}" ]; then
    account_env="$(cat <<EOF
${account_env}
OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID=${OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID}
EOF
)"
  fi
else
  account_env="$(cat <<EOF
${account_env}
OXIDE_ACCOUNT_PAYMASTER=${OXIDE_ACCOUNT_PAYMASTER:?OXIDE_ACCOUNT_PAYMASTER required when OXIDE_ACCOUNT_PIMLICO_API_KEY is unset}
OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY=${OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY:?OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY required when OXIDE_ACCOUNT_PIMLICO_API_KEY is unset}
OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY=${OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY:?OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY required when OXIDE_ACCOUNT_PIMLICO_API_KEY is unset}
EOF
)"
fi

# resolver-service: the version-independent half is always written. The SIPABroadcaster
# block is appended only when RESOLVER_START=true; the service refuses to start
# without it, which is why the unit stays disabled until then.
RESOLVER_PORT="${OXIDE_RESOLVER_HTTP_PORT:-8081}"
resolver_env="$(cat <<EOF
OXIDE_RESOLVER_HTTP_HOST=0.0.0.0
OXIDE_RESOLVER_HTTP_PORT=${RESOLVER_PORT}
OXIDE_RESOLVER_PRIVATE_KEY=${OXIDE_RESOLVER_PRIVATE_KEY:?OXIDE_RESOLVER_PRIVATE_KEY required}
OXIDE_RESOLVER_REGISTRY_ADDRESS=${OXIDE_RESOLVER_REGISTRY_ADDRESS:?OXIDE_RESOLVER_REGISTRY_ADDRESS required}
OXIDE_RESOLVER_L1_RPC_URL=${OXIDE_RESOLVER_L1_RPC_URL:?OXIDE_RESOLVER_L1_RPC_URL required}
OXIDE_RESOLVER_DEPOSIT_TOKENS=${OXIDE_RESOLVER_DEPOSIT_TOKENS:?OXIDE_RESOLVER_DEPOSIT_TOKENS required (non-empty)}
OXIDE_RESOLVER_DATA_DIR=${OXIDE_RESOLVER_DATA_DIR:-/var/lib/oxide-resolver-service}
EOF
)"
if [ "$RESOLVER_START" = true ]; then
  resolver_env="$(cat <<EOF
${resolver_env}
OXIDE_RESOLVER_AZTEC_NODE_URL=${OXIDE_RESOLVER_AZTEC_NODE_URL:?OXIDE_RESOLVER_AZTEC_NODE_URL required to start}
OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS=${OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS:?OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS required to start}
OXIDE_RESOLVER_L2_ACCOUNT_SECRET=${OXIDE_RESOLVER_L2_ACCOUNT_SECRET:?OXIDE_RESOLVER_L2_ACCOUNT_SECRET required to start}
OXIDE_RESOLVER_L2_ACCOUNT_SALT=${OXIDE_RESOLVER_L2_ACCOUNT_SALT:?OXIDE_RESOLVER_L2_ACCOUNT_SALT required to start}
OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS=${OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS:?OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS required to start}
EOF
)"
fi

# relayer: staged disabled at env time. Per-version cutover supplies the version
# registry, Aztec node, SubsidyManager, and L1 signing key.
if [ "$RELAYER_START" = true ]; then
  RELAYER_VERSION="${OXIDE_VERSION:?OXIDE_VERSION required to start}"
else
  RELAYER_VERSION="${OXIDE_VERSION:-staged}"
fi
RELAYER_STATE_PATH="${OXIDE_RELAYER_STATE_PATH:-/var/lib/oxide-relayer/${RELAYER_VERSION}/oxide-relayer.sqlite3}"
relayer_env="$(cat <<EOF
OXIDE_RELAYER_STATE_PATH=${RELAYER_STATE_PATH}
EOF
)"
if [ "$RELAYER_START" = true ]; then
  relayer_env="$(cat <<EOF
OXIDE_ENV_REGISTRY_URL=${OXIDE_ENV_REGISTRY_URL:?OXIDE_ENV_REGISTRY_URL required to start}
OXIDE_VERSION=${RELAYER_VERSION}
L1_RPC_URL=${L1_RPC_URL:?L1_RPC_URL required to start}
AZTEC_NODE_URL=${AZTEC_NODE_URL:?AZTEC_NODE_URL required to start}
L1_PRIVATE_KEY=${L1_PRIVATE_KEY:?L1_PRIVATE_KEY required to start}
OXIDE_RELAYER_SIGNER=${OXIDE_RELAYER_SIGNER:-env}
OXIDE_RELAYER_SUBSIDY_MANAGER=${OXIDE_RELAYER_SUBSIDY_MANAGER:?OXIDE_RELAYER_SUBSIDY_MANAGER required to start}
OXIDE_RELAYER_STATE_PATH=${RELAYER_STATE_PATH}
OXIDE_RELAYER_WORKER_ID=${OXIDE_RELAYER_WORKER_ID:-${ENV_NAME}-${RELAYER_VERSION}}
EOF
)"
  for optional in \
    OXIDE_RELAYER_MODES \
    OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER \
    OXIDE_RELAYER_PROVER_NODE_URL \
    OXIDE_RELAYER_REWARD_RECEIVER \
    OXIDE_RELAYER_MIN_PROFIT \
    OXIDE_RELAYER_GAS_SAFETY_MULTIPLIER \
    OXIDE_RELAYER_MAX_FEE_PER_GAS \
    OXIDE_RELAYER_ALLOW_UNPROFITABLE \
    OXIDE_RELAYER_MULTICALL3 \
    OXIDE_RELAYER_RESOLVER_SCOPE \
    OXIDE_RELAYER_RESOLVER_ALLOWLIST \
    OXIDE_RELAYER_LEASE_TTL_MS \
    OXIDE_RELAYER_SWEEP_RETRY_BACKOFF_MS \
    OXIDE_RELAYER_SWEEP_MAX_ATTEMPTS \
    DISABLE_SUBMISSION; do
    if [ -n "${!optional:-}" ]; then
      relayer_env="${relayer_env}
${optional}=${!optional}"
    fi
  done
fi

# ---------- Stage each service over SSM ----------

log "== Stage account-service (start now) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-account-service "$ACCOUNT_IMAGE_URI" \
  "$account_env" true "$ACCOUNT_PORT" "stage account-service ${TAG}"

log "== Stage resolver-service (start=${RESOLVER_START}) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-resolver-service "$RESOLVER_IMAGE_URI" \
  "$resolver_env" "$RESOLVER_START" "$RESOLVER_PORT" "stage resolver-service ${TAG}"

log "== Stage relayer (start=${RELAYER_START}) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-relayer "$RELAYER_IMAGE_URI" \
  "$relayer_env" "$RELAYER_START" "" "stage relayer ${TAG}"

# No target-group registration: the host sits behind no load balancer. CloudFront
# reaches resolver-service by the EIP's public DNS, account-service is reached
# directly on the EIP, and relayer is egress-only.

log "Done. host=${INSTANCE_ID} tag=${TAG} resolver_started=${RESOLVER_START} relayer_started=${RELAYER_START}"
