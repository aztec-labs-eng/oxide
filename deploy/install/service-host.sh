#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

[ -n "${ENV_NAME:-}" ] || oxide::die "service-host: ENV_NAME is not set — the deploy orchestrator exports it."
RESOLVER_START="${RESOLVER_START:-false}"
STAGE_ACCOUNT="${STAGE_ACCOUNT:-true}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""
# The env-body handoff slot; the svc-host role reads exactly this path (modules/service-host).
export OXIDE_STAGE_PARAM_PREFIX="/oxide/${ENV_NAME}/resolver/host-stage"

log() { oxide::log "$@"; }
die() { oxide::die "$@"; }

for var in INSTANCE_ID RESOLVER_SERVICE_IMAGE; do
  [ -n "${!var:-}" ] || die "service-host: missing required env ${var}."
done
if [ "$STAGE_ACCOUNT" = true ]; then
  [ -n "${ACCOUNT_SERVICE_IMAGE:-}" ] || die "service-host: missing required env ACCOUNT_SERVICE_IMAGE."
fi
for t in aws jq; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done


log "Waiting for host ${INSTANCE_ID} provisioning (cloud-init + docker + node)..."
oxide::wait_host_provisioned "$INSTANCE_ID" docker node \
  || die "host ${INSTANCE_ID} did not finish provisioning (cloud-init/docker/node) in time."


if [ "$STAGE_ACCOUNT" = true ]; then
ACCOUNT_PORT="${OXIDE_ACCOUNT_HTTP_PORT:-8082}"
account_env="$(cat <<EOF
OXIDE_ACCOUNT_HTTP_HOST=0.0.0.0
OXIDE_ACCOUNT_HTTP_PORT=${ACCOUNT_PORT}
OXIDE_ACCOUNT_CHAIN_ID=${OXIDE_ACCOUNT_CHAIN_ID:?OXIDE_ACCOUNT_CHAIN_ID required}
OXIDE_ACCOUNT_L1_RPC_URL=${OXIDE_ACCOUNT_L1_RPC_URL:?OXIDE_ACCOUNT_L1_RPC_URL required}
OXIDE_ACCOUNT_REGISTRY=${OXIDE_ACCOUNT_REGISTRY:?OXIDE_ACCOUNT_REGISTRY required}
OXIDE_ACCOUNT_FACTORY=${OXIDE_ACCOUNT_FACTORY:?OXIDE_ACCOUNT_FACTORY required}
EOF
)"
if [ -n "${OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY:-}" ]; then
  account_env="$(cat <<EOF
${account_env}
OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY=${OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY}
EOF
)"
elif [ -n "${OXIDE_ACCOUNT_DOMAIN_OWNER:-}" ]; then
  account_env="$(cat <<EOF
${account_env}
OXIDE_ACCOUNT_DOMAIN_OWNER=${OXIDE_ACCOUNT_DOMAIN_OWNER}
EOF
)"
else
  die "service-host: set OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY (env holds the key) or OXIDE_ACCOUNT_DOMAIN_OWNER (external owner)."
fi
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

RESOLVER_SVC=oxide-resolver-watcher
RESOLVER_DEFAULT_PORT=8083
RESOLVER_PROXY_KIND=none
[ -n "${OXIDE_RESOLVER_DB_URL:-}" ] || die "service-host: the resolver watcher requires OXIDE_RESOLVER_DB_URL."

RESOLVER_PORT="${OXIDE_RESOLVER_HTTP_PORT:-$RESOLVER_DEFAULT_PORT}"
resolver_env="$(cat <<EOF
OXIDE_RESOLVER_MODE=watcher
OXIDE_RESOLVER_HTTP_HOST=0.0.0.0
OXIDE_RESOLVER_HTTP_PORT=${RESOLVER_PORT}
OXIDE_RESOLVER_PROXY_KIND=${RESOLVER_PROXY_KIND}
OXIDE_RESOLVER_PRIVATE_KEY=${OXIDE_RESOLVER_PRIVATE_KEY:?OXIDE_RESOLVER_PRIVATE_KEY required}
OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS=${OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS:?OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS required}
OXIDE_RESOLVER_L1_RPC_URL=${OXIDE_RESOLVER_L1_RPC_URL:?OXIDE_RESOLVER_L1_RPC_URL required}
OXIDE_RESOLVER_DEPOSIT_TOKENS=${OXIDE_RESOLVER_DEPOSIT_TOKENS:?OXIDE_RESOLVER_DEPOSIT_TOKENS required (non-empty)}
OXIDE_RESOLVER_DATA_DIR=${OXIDE_RESOLVER_DATA_DIR:-/var/lib/${RESOLVER_SVC}}
OXIDE_RESOLVER_DB_URL=${OXIDE_RESOLVER_DB_URL}
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=${OTEL_EXPORTER_OTLP_METRICS_ENDPOINT:-}
OTEL_RESOURCE_ATTRIBUTES=${OTEL_RESOURCE_ATTRIBUTES:-}
OXIDE_HOST_LOG_GROUP=${OXIDE_HOST_LOG_GROUP:-}
OXIDE_HOST_LOG_STREAM=${OXIDE_HOST_LOG_STREAM:-}
EOF
)"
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
fi


if [ "$STAGE_ACCOUNT" = true ]; then
  log "== Stage account-service (start now) =="
  oxide::svc_ssm_run_host_stage "$INSTANCE_ID" oxide-account-service "$ACCOUNT_SERVICE_IMAGE" \
    "$account_env" true "$ACCOUNT_PORT" "stage account-service"
else
  log "== account-service not staged (STAGE_ACCOUNT=false) =="
fi

log "== Stage ${RESOLVER_SVC} (start=${RESOLVER_START}) =="
oxide::svc_ssm_run_host_stage "$INSTANCE_ID" "$RESOLVER_SVC" "$RESOLVER_SERVICE_IMAGE" \
  "$resolver_env" "$RESOLVER_START" "$RESOLVER_PORT" "stage ${RESOLVER_SVC}"


log "Done. host=${INSTANCE_ID} resolver=${RESOLVER_SVC} resolver_started=${RESOLVER_START}"
