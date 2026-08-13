#!/usr/bin/env bash
#
# Stages the deployment env's off-chain services onto its service host: account-service, and the
# resolver's deposit watcher/broadcaster. The images arrive already built (deploy/service-images-stage.sh)
# and the host already exists (infra/deployment-env owns the instance and its stable EIP); this script
# only writes each service's env and unit onto the host over SSM.
#
# account-service is reached at the EIP directly on its port; the watcher has no public listener at
# all. The host registers nowhere — no load balancer. account-service public on the EIP is a
# testnet-only posture: it verifies nothing and its signatures cost nothing on Sepolia.
# STAGE_ACCOUNT=false (deployment envs without the ERC-4337 stack) stages the watcher only. The ENS
# CCIP gateway half is the elastic Lambda fleet, not this host. The relayer is not staged here — each
# version runs its own relayer host (deploy/relayer-stage.sh).
#
# account-service starts at env time (its env is fully known). The watcher can only START once a
# version supplies its version-specific block — so it is staged disabled here and the per-version
# resolver cutover re-runs this with RESOLVER_START=true and the matching env present.
#
# All inputs arrive via env (the TS step resolves them from SSM + Secrets Manager); diagnostics go to
# stderr. Inputs:
#   DEPLOYMENT_ENV_NAME                     env name (default dev)
#   STAGE_ACCOUNT                "false" skips account-service entirely (default true)
#   INSTANCE_ID                  the service host, from the infra/deployment-env apply
#   ACCOUNT_SERVICE_IMAGE RESOLVER_SERVICE_IMAGE   fully-qualified image URIs (account only when staged)
#
# account-service env (written into /etc/default/oxide-account-service):
#   OXIDE_ACCOUNT_HTTP_PORT OXIDE_ACCOUNT_CHAIN_ID OXIDE_ACCOUNT_L1_RPC_URL
#   OXIDE_ACCOUNT_REGISTRY OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY OXIDE_ACCOUNT_FACTORY
#   Pimlico mode: OXIDE_ACCOUNT_PIMLICO_API_KEY [OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID]
#   self mode: OXIDE_ACCOUNT_PAYMASTER OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY
#              OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY
#
# resolver watcher env (only the version-independent half is required here; the
# SIPABroadcaster block arrives with RESOLVER_START=true):
#   OXIDE_RESOLVER_HTTP_PORT OXIDE_RESOLVER_PRIVATE_KEY OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS
#   OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS OXIDE_RESOLVER_DATA_DIR
#   OXIDE_RESOLVER_DB_URL (the shared SQL store both halves read) [OXIDE_RESOLVER_POLL_INTERVAL_MS]
#   RESOLVER_START=true adds: OXIDE_RESOLVER_AZTEC_NODE_URL OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS
#     OXIDE_RESOLVER_L2_ACCOUNT_SECRET OXIDE_RESOLVER_L2_ACCOUNT_SALT

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
RESOLVER_START="${RESOLVER_START:-false}"
STAGE_ACCOUNT="${STAGE_ACCOUNT:-true}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

# log / die come from services/aws/lib.sh.
log() { oxide::log "$@"; }
die() { oxide::die "$@"; }

for var in INSTANCE_ID RESOLVER_SERVICE_IMAGE; do
  [ -n "${!var:-}" ] || die "deployment-env-services-stage: missing required env ${var}."
done
if [ "$STAGE_ACCOUNT" = true ]; then
  [ -n "${ACCOUNT_SERVICE_IMAGE:-}" ] || die "deployment-env-services-stage: missing required env ACCOUNT_SERVICE_IMAGE."
fi
for t in aws jq; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

# ---------- Wait for the host to finish provisioning ----------

# The launch-template user-data installs docker + node over the first ~minute; wait for cloud-init and
# both binaries before staging, or host_stage hits "docker: not found". A host Terraform created on
# this run is exactly the case that needs it.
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

log "Waiting for host ${INSTANCE_ID} provisioning (cloud-init + docker + node)..."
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

# The resolver half staged on this host: the deposit watcher/broadcaster + /health, with resolution state
# in the shared SQL store and CCIP served by the elastic gateway fleet.
RESOLVER_SVC=oxide-resolver-watcher
# The watcher serves /health only, so the port is a health-gate detail, not a public entrypoint. 8083 rather
# than 8081 keeps it clear of the port the host SG still opens.
RESOLVER_DEFAULT_PORT=8083
# Serves /health on loopback only; no proxy in front of it.
RESOLVER_PROXY_KIND=none
# Checked here so a missing store fails the stage, not the staged unit's config load.
[ -n "${OXIDE_RESOLVER_DB_URL:-}" ] || die "deployment-env-services-stage: the resolver watcher requires OXIDE_RESOLVER_DB_URL."

# resolver: the version-independent half is always written. The SIPABroadcaster
# block is appended only when RESOLVER_START=true; the watcher refuses to start
# without it, which is why the unit stays disabled until then.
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

# ---------- Stage each service over SSM ----------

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

# No target-group registration: the host sits behind no load balancer. account-service is reached
# directly on the EIP and the watcher takes no inbound traffic at all.

log "Done. host=${INSTANCE_ID} resolver=${RESOLVER_SVC} resolver_started=${RESOLVER_START}"
