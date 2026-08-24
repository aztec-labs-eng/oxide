#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

[ -n "${ENV_NAME:-}" ] || oxide::die "relayer-host: ENV_NAME is not set — the deploy orchestrator exports it."
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""
# The env-body handoff slot, version-scoped so two versions' relayers can stage concurrently; the
# relayer host role reads exactly this path (modules/relayer-host).
export OXIDE_STAGE_PARAM_PREFIX="/oxide/${ENV_NAME}/relayer/host-stage/${VERSION:-unversioned}"

for var in VERSION RELAYER_IMAGE INSTANCE_ID \
  OXIDE_ENV_MANIFEST_URL L1_RPC_URL AZTEC_NODE_URL L1_PRIVATE_KEY \
  OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER; do
  [ -n "${!var:-}" ] || oxide::die "relayer-host: missing required env ${var}."
done
for t in aws jq; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done


oxide::log "Waiting for ${INSTANCE_ID} to register with SSM..."
aws ec2 wait instance-running --instance-ids "$INSTANCE_ID"
ssm_online=
for _ in $(seq 1 60); do
  ping="$(aws ssm describe-instance-information \
    --filters "Key=InstanceIds,Values=${INSTANCE_ID}" \
    --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)"
  if [ "$ping" = "Online" ]; then ssm_online=1; break; fi
  sleep 10
done
[ -n "$ssm_online" ] || oxide::die "instance ${INSTANCE_ID} never registered with SSM (PingStatus != Online)."

oxide::log "Waiting for host provisioning (cloud-init + docker)..."
oxide::wait_host_provisioned "$INSTANCE_ID" docker \
  || oxide::die "host ${INSTANCE_ID} did not finish provisioning (cloud-init/docker) in time."


RELAYER_STATE_PATH="${OXIDE_RELAYER_STATE_PATH:-/var/lib/oxide-relayer/oxide-relayer.sqlite3}"
relayer_env="$(cat <<EOF
OXIDE_ENV_MANIFEST_URL=${OXIDE_ENV_MANIFEST_URL}
OXIDE_VERSION=${VERSION}
L1_RPC_URL=${L1_RPC_URL}
AZTEC_NODE_URL=${AZTEC_NODE_URL}
L1_PRIVATE_KEY=${L1_PRIVATE_KEY}
OXIDE_RELAYER_SIGNER=${OXIDE_RELAYER_SIGNER:-env}
OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER=${OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER}
OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER=${OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER}
OXIDE_RELAYER_STATE_PATH=${RELAYER_STATE_PATH}
OXIDE_RELAYER_WORKER_ID=${OXIDE_RELAYER_WORKER_ID:-${ENV_NAME}-${VERSION}}
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=${OTEL_EXPORTER_OTLP_METRICS_ENDPOINT:-}
OXIDE_HOST_LOG_GROUP=${OXIDE_HOST_LOG_GROUP:-/oxide/${ENV_NAME}/relayer}
OXIDE_HOST_LOG_STREAM=${OXIDE_HOST_LOG_STREAM:-${VERSION}}
EOF
)"
for optional in \
  OXIDE_RELAYER_MODES \
  OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE \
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
  DISABLE_SUBMISSION; do
  if [ -n "${!optional:-}" ]; then
    relayer_env="${relayer_env}
${optional}=${!optional}"
  fi
done


oxide::log "== Stage relayer on ${INSTANCE_ID} (start now) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-relayer "$RELAYER_IMAGE" \
  "$relayer_env" true "" "stage relayer ${VERSION}"

oxide::log "Done. host=${INSTANCE_ID} image=${RELAYER_IMAGE} version=${VERSION}"
