#!/usr/bin/env bash
#
# Per-env staging of the off-chain HTTP services (account-service, resolver-service).
# Builds service images, pushes them to ECR under tag <env>-<gitshort>,
# launches-or-reuses the shared (non-Nitro) service host, associates the host's
# stable EIP, and stages each service over SSM. account-service is reached at the
# EIP directly on its port, resolver-service via CloudFront (pointed at the host's
# public DNS) for HTTPS. The host registers nowhere — no load balancer.
# account-service public on the EIP is a testnet-only posture: it verifies nothing
# and its signatures cost nothing on Sepolia; STAGE_ACCOUNT=false (envs without the
# ERC-4337 stack) stages resolver-service only. The relayer is not staged here —
# each version runs its own relayer host (deploy/relayer-stage.sh).
#
# account-service starts at env time (its env is fully known). resolver-service
# can only START once a version supplies its version-specific block — so it is
# staged disabled here and the per-version resolver cutover re-runs this with
# RESOLVER_START=true and the matching env present.
#
# All inputs arrive via env (the operator / TS step resolves them from SSM +
# Secrets Manager); diagnostics go to stderr. Inputs:
#   ENV_NAME                     env name (default dev)
#   STAGE_ACCOUNT                "false" skips account-service entirely (default true)
#   ACCOUNT_SERVICE_URI RESOLVER_SERVICE_URI   ECR repo URIs (account only when staged)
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
# resolver env (only the version-independent half is required here; the
# SIPABroadcaster block arrives with RESOLVER_START=true):
#   OXIDE_RESOLVER_HTTP_PORT OXIDE_RESOLVER_PRIVATE_KEY OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS
#   OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS OXIDE_RESOLVER_DATA_DIR
#   [OXIDE_RESOLVER_POLL_INTERVAL_MS]
#   OXIDE_RESOLVER_MODE=all (default) stages oxide-resolver-service: gateway + watcher, local state
#     (requires OXIDE_RESOLVER_REDIS_URL — the gateway's rate limiter has no in-process fallback).
#   OXIDE_RESOLVER_MODE=watcher stages oxide-resolver-watcher against the shared SQL store
#     (requires OXIDE_RESOLVER_DB_URL); the CCIP gateway half is staged by resolver-gateway-stage.sh.
#   RESOLVER_START=true adds: OXIDE_RESOLVER_AZTEC_NODE_URL OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS
#     OXIDE_RESOLVER_L2_ACCOUNT_SECRET OXIDE_RESOLVER_L2_ACCOUNT_SALT
#     [OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS]  (absent → the L2 account pays from its fee-juice balance)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

ENV_NAME="${ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
RESOLVER_START="${RESOLVER_START:-false}"
STAGE_ACCOUNT="${STAGE_ACCOUNT:-true}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

# log / die / with_retry / ecr_login / ecr_tag_exists come from services/aws/lib.sh.
log() { oxide::log "$@"; }
die() { oxide::die "$@"; }
with_retry() { oxide::with_retry "$@"; }
ecr_login() { oxide::ecr_login "$RESOLVER_SERVICE_URI"; }
ecr_tag_exists() { oxide::ecr_tag_exists "$@"; }

for var in RESOLVER_SERVICE_URI LAUNCH_TEMPLATE_ID EIP_ALLOCATION_ID; do
  [ -n "${!var:-}" ] || die "env-services-stage: missing required env ${var}."
done
if [ "$STAGE_ACCOUNT" = true ]; then
  [ -n "${ACCOUNT_SERVICE_URI:-}" ] || die "env-services-stage: missing required env ACCOUNT_SERVICE_URI."
fi
for t in aws docker jq git; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

# ---------- ECR image URIs ----------

# Tag by env + commit. Same inputs ⇒ same tag ⇒ reuse (the build is
# deterministic). FORCE pushes under a fresh tag rather than failing on the
# immutable-tag overwrite.
TAG="${ENV_NAME}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
RESOLVER_REPO="${RESOLVER_SERVICE_URI##*/}"

account_exists=false
resolver_exists=false
if [ "$STAGE_ACCOUNT" = true ] && ecr_tag_exists "${ACCOUNT_SERVICE_URI##*/}" "$TAG"; then account_exists=true; fi
if ecr_tag_exists "$RESOLVER_REPO" "$TAG"; then resolver_exists=true; fi

if [ "$FORCE" = true ] && { [ "$account_exists" = true ] || [ "$resolver_exists" = true ]; }; then
  TAG="${TAG}-$(date +%s)"
  account_exists=false
  resolver_exists=false
  log "At least one service image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
fi

RESOLVER_IMAGE_URI="${RESOLVER_SERVICE_URI}:${TAG}"

# ---------- Build + push (plain docker images, no nitro/EIF) ----------

# Source-epoch stamps deterministic mtimes so two builds of the same commit match.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

build_account=false
[ "$STAGE_ACCOUNT" = true ] && [ "$account_exists" = false ] && build_account=true
build_resolver=true
[ "$resolver_exists" = true ] && build_resolver=false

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

if [ "$build_account" = true ] || [ "$build_resolver" = true ]; then
  log "== Push images to ECR (${TAG}) =="
  with_retry ecr_login
fi
if [ "$build_account" = true ]; then
  docker tag oxide-account-service:latest "${ACCOUNT_SERVICE_URI}:${TAG}"
  with_retry docker push "${ACCOUNT_SERVICE_URI}:${TAG}"
elif [ "$STAGE_ACCOUNT" = true ]; then
  log "  account-service ${TAG} already in ECR; skipping push."
fi
if [ "$resolver_exists" = true ]; then
  log "  resolver-service ${TAG} already in ECR; skipping push."
else
  docker tag oxide-resolver-service:latest "$RESOLVER_IMAGE_URI"
  with_retry docker push "$RESOLVER_IMAGE_URI"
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
if [ "$STAGE_ACCOUNT" = true ]; then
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
fi

# The resolver half staged on this host: `all` (default) is the single-process service on local state;
# `watcher` runs only the deposit watcher/broadcaster + /health, with resolution state in the shared
# SQL store and CCIP served by the elastic gateway fleet.
RESOLVER_MODE="${OXIDE_RESOLVER_MODE:-all}"
case "$RESOLVER_MODE" in
  all)
    RESOLVER_SVC=oxide-resolver-service
    RESOLVER_DEFAULT_PORT=8081
    # Behind the CDN, so the real client IP arrives in the last X-Forwarded-For entry.
    RESOLVER_TRUST_PROXY=true
    # Checked here so a missing limiter store fails the stage, not the staged unit's config load.
    [ -n "${OXIDE_RESOLVER_REDIS_URL:-}" ] || die "env-services-stage: all mode requires OXIDE_RESOLVER_REDIS_URL (the gateway's rate limiter has no in-process fallback)."
    ;;
  watcher)
    RESOLVER_SVC=oxide-resolver-watcher
    # NOT 8081: the watcher is staged while the legacy single-process service is still serving on that port
    # (it owns the on-chain URL until the flip, and is disabled by hand only after the drain). Sharing the port
    # would leave the watcher crash-looping on a bind failure while the legacy container answered its health gate.
    RESOLVER_DEFAULT_PORT=8083
    # Serves /health on loopback only; no proxy in front of it.
    RESOLVER_TRUST_PROXY=false
    [ -n "${OXIDE_RESOLVER_DB_URL:-}" ] || die "env-services-stage: watcher mode requires OXIDE_RESOLVER_DB_URL."
    ;;
  *) die "env-services-stage: OXIDE_RESOLVER_MODE must be all or watcher (got '${RESOLVER_MODE}'); the gateway half is staged by resolver-gateway-stage.sh." ;;
esac

# resolver: the version-independent half is always written. The SIPABroadcaster
# block is appended only when RESOLVER_START=true; the service refuses to start
# without it, which is why the unit stays disabled until then.
RESOLVER_PORT="${OXIDE_RESOLVER_HTTP_PORT:-$RESOLVER_DEFAULT_PORT}"
resolver_env="$(cat <<EOF
OXIDE_RESOLVER_MODE=${RESOLVER_MODE}
OXIDE_RESOLVER_HTTP_HOST=0.0.0.0
OXIDE_RESOLVER_HTTP_PORT=${RESOLVER_PORT}
OXIDE_RESOLVER_TRUST_PROXY=${RESOLVER_TRUST_PROXY}
OXIDE_RESOLVER_PRIVATE_KEY=${OXIDE_RESOLVER_PRIVATE_KEY:?OXIDE_RESOLVER_PRIVATE_KEY required}
OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS=${OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS:?OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS required}
OXIDE_RESOLVER_L1_RPC_URL=${OXIDE_RESOLVER_L1_RPC_URL:?OXIDE_RESOLVER_L1_RPC_URL required}
OXIDE_RESOLVER_DEPOSIT_TOKENS=${OXIDE_RESOLVER_DEPOSIT_TOKENS:?OXIDE_RESOLVER_DEPOSIT_TOKENS required (non-empty)}
OXIDE_RESOLVER_DATA_DIR=${OXIDE_RESOLVER_DATA_DIR:-/var/lib/${RESOLVER_SVC}}
EOF
)"
if [ -n "${OXIDE_RESOLVER_DB_URL:-}" ]; then
  resolver_env="${resolver_env}
OXIDE_RESOLVER_DB_URL=${OXIDE_RESOLVER_DB_URL}"
fi
if [ -n "${OXIDE_RESOLVER_REDIS_URL:-}" ]; then
  resolver_env="${resolver_env}
OXIDE_RESOLVER_REDIS_URL=${OXIDE_RESOLVER_REDIS_URL}"
fi
if [ -n "${OXIDE_RESOLVER_POLL_INTERVAL_MS:-}" ]; then
  resolver_env="${resolver_env}
OXIDE_RESOLVER_POLL_INTERVAL_MS=${OXIDE_RESOLVER_POLL_INTERVAL_MS}"
fi
if [ "$RESOLVER_START" = true ]; then
  resolver_env="$(cat <<EOF
${resolver_env}
OXIDE_RESOLVER_AZTEC_NODE_URL=${OXIDE_RESOLVER_AZTEC_NODE_URL:?OXIDE_RESOLVER_AZTEC_NODE_URL required to start}
OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS=${OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS:?OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS required to start}
OXIDE_RESOLVER_L2_ACCOUNT_SECRET=${OXIDE_RESOLVER_L2_ACCOUNT_SECRET:?OXIDE_RESOLVER_L2_ACCOUNT_SECRET required to start}
OXIDE_RESOLVER_L2_ACCOUNT_SALT=${OXIDE_RESOLVER_L2_ACCOUNT_SALT:?OXIDE_RESOLVER_L2_ACCOUNT_SALT required to start}
EOF
)"
  # Absent → the resolver's L2 account pays broadcast fees from its own fee-juice balance.
  if [ -n "${OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS:-}" ]; then
    resolver_env="${resolver_env}
OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS=${OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS}"
  fi
fi

# ---------- Stage each service over SSM ----------

if [ "$STAGE_ACCOUNT" = true ]; then
  log "== Stage account-service (start now) =="
  oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-account-service "${ACCOUNT_SERVICE_URI}:${TAG}" \
    "$account_env" true "$ACCOUNT_PORT" "stage account-service ${TAG}"
else
  log "== account-service not staged (STAGE_ACCOUNT=false) =="
fi

log "== Stage ${RESOLVER_SVC} (start=${RESOLVER_START}) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" "$RESOLVER_SVC" "$RESOLVER_IMAGE_URI" \
  "$resolver_env" "$RESOLVER_START" "$RESOLVER_PORT" "stage ${RESOLVER_SVC} ${TAG}"

# No target-group registration: the host sits behind no load balancer. CloudFront
# reaches resolver-service by the EIP's public DNS and account-service is reached
# directly on the EIP.

log "Done. host=${INSTANCE_ID} tag=${TAG} resolver=${RESOLVER_SVC} resolver_started=${RESOLVER_START}"
