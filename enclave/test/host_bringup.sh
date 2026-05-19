#!/usr/bin/env bash
# Bring up an oxide-tee enclave + proxy on the dev Nitro host.
#
# Operator runbook for the manual "deploy_bridge --production then register-enclave"
# loop against a fresh portal. The same sequence is what the future automated
# `register-enclave` job in `.github/workflows/cd-dev.yml` needs to drive via SSM
# Run Command after the deploy-bridge job produces the new portal addresses.
#
# Inputs (env):
#   OXIDE_TEE_IMAGE_TAG   Required. ECR tag for both oxide-tee + oxide-tee-proxy
#                         (e.g. the cd-dev release tag `dev-2026.05.19`, or a
#                         dry-run stamp like `dry-run-<date>`). Both repos must
#                         carry this tag for the pull to succeed.
#   OXIDE_ECR             Optional. ECR registry host. Defaults to dev account.
#
# Idempotency:
#   Re-running terminates any prior enclave, rebuilds the EIF, restarts socat
#   + proxy. Safe to re-invoke after a transient failure.
#
# Invocation from a local devbox (no SSH key on the host — SSM-only):
#   B64=$(base64 -w0 enclave/test/host_bringup.sh)
#   aws ssm send-command --profile <p> --region us-east-1 \
#     --instance-ids <nitro-host-id> \
#     --document-name AWS-RunShellScript \
#     --timeout-seconds 1200 \
#     --parameters "commands=[\"echo '$B64' | base64 -d | OXIDE_TEE_IMAGE_TAG=<tag> sudo -E bash\"]"
#
# Expected wall time: ~2 min (pull + build EIF + run + start proxy).

set -euo pipefail
exec > >(tee -a /var/log/oxide-tee-bringup.log) 2>&1
echo "=== $(date -u) START ==="

: "${OXIDE_TEE_IMAGE_TAG:?OXIDE_TEE_IMAGE_TAG is required (ECR tag for oxide-tee + oxide-tee-proxy)}"
OXIDE_ECR="${OXIDE_ECR:-694559095512.dkr.ecr.us-east-1.amazonaws.com}"

# Enclave resource allocation. Defaults match the design's production config
# (2 vCPU / 4 GiB, per DESIGN.md and /etc/nitro_enclaves/allocator.yaml).
# Override only if the host is constrained — small Nitro instances may need
# 3072 MiB to leave headroom for socat + the proxy container.
ENCLAVE_MEMORY_MIB="${ENCLAVE_MEMORY_MIB:-4096}"
ENCLAVE_CPU_COUNT="${ENCLAVE_CPU_COUNT:-2}"
ENCLAVE_CID="${ENCLAVE_CID:-16}"

# VSOCK port the in-enclave socat listens on; matches enclave/start.sh's default.
ENCLAVE_VSOCK_PORT="${ENCLAVE_VSOCK_PORT:-5000}"
# Host-side TCP port that bridges to the enclave's VSOCK. Internal to the host.
HOST_BRIDGE_TCP_PORT="${HOST_BRIDGE_TCP_PORT:-5001}"
# Public-facing HTTP port the proxy exposes. Reachable via SSM port-forward only
# unless the SG is opened up.
PROXY_HTTP_PORT="${PROXY_HTTP_PORT:-8080}"

echo === ensure nitro-enclaves-allocator running ===
systemctl start nitro-enclaves-allocator.service || true
systemctl is-active nitro-enclaves-allocator.service

echo === ensure docker daemon running ===
systemctl start docker || systemctl enable --now docker
docker version --format '{{.Server.Version}}'

echo === ECR login ===
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin "$OXIDE_ECR"

echo === pull images ===
docker pull "$OXIDE_ECR/oxide-tee:$OXIDE_TEE_IMAGE_TAG"
docker pull "$OXIDE_ECR/oxide-tee-proxy:$OXIDE_TEE_IMAGE_TAG"
docker tag "$OXIDE_ECR/oxide-tee:$OXIDE_TEE_IMAGE_TAG" oxide-tee-enclave:latest
docker tag "$OXIDE_ECR/oxide-tee-proxy:$OXIDE_TEE_IMAGE_TAG" oxide-tee-proxy:latest

echo === build EIF ===
mkdir -p /var/oxide
nitro-cli build-enclave \
  --docker-uri oxide-tee-enclave:latest \
  --output-file /var/oxide/oxide-tee.eif \
  > /var/oxide/measurements.json
echo "--- measurements.json ---"
cat /var/oxide/measurements.json

echo === terminate any prior enclaves ===
nitro-cli terminate-enclave --all 2>&1 || true

echo === run enclave non-debug ===
# Non-debug mode: PCR0 reflects the real EIF measurement (not zeros), and the
# enclave's NSM produces attestations signed by a real AWS Nitro leaf cert —
# the only kind the production CertManager will accept.
nitro-cli run-enclave \
  --eif-path /var/oxide/oxide-tee.eif \
  --memory "$ENCLAVE_MEMORY_MIB" \
  --cpu-count "$ENCLAVE_CPU_COUNT" \
  --enclave-cid "$ENCLAVE_CID"
nitro-cli describe-enclaves | tee /var/oxide/enclave-state.json

echo === kill prior bridge/proxy ===
systemctl stop oxide-vsock-bridge 2>&1 || true
docker rm -f oxide-tee-proxy 2>&1 || true

echo "=== start vsock bridge: TCP $HOST_BRIDGE_TCP_PORT (127.0.0.1) -> VSOCK $ENCLAVE_CID:$ENCLAVE_VSOCK_PORT ==="
# systemd-run --scope/--unit so socat survives the SSM session exit. Without this
# the backgrounded socat dies when SSM closes the shell.
systemd-run --unit oxide-vsock-bridge \
  --description "Oxide host TCP $HOST_BRIDGE_TCP_PORT -> enclave VSOCK $ENCLAVE_CID:$ENCLAVE_VSOCK_PORT" \
  /usr/bin/socat -d -d \
    "TCP-LISTEN:${HOST_BRIDGE_TCP_PORT},fork,reuseaddr,bind=127.0.0.1" \
    "VSOCK-CONNECT:${ENCLAVE_CID}:${ENCLAVE_VSOCK_PORT}"
sleep 1
ss -ltnp | grep ":${HOST_BRIDGE_TCP_PORT} " || true

echo "=== start proxy on host port $PROXY_HTTP_PORT ==="
docker run -d --name oxide-tee-proxy \
  --network=host \
  -e OXIDE_PROXY_HTTP_PORT="$PROXY_HTTP_PORT" \
  -e OXIDE_PROXY_TCP_HOST=127.0.0.1 \
  -e OXIDE_PROXY_TCP_PORT="$HOST_BRIDGE_TCP_PORT" \
  oxide-tee-proxy:latest
sleep 2
docker logs oxide-tee-proxy 2>&1 | tail -5

echo === proxy /health ===
curl -sS --max-time 5 "http://127.0.0.1:${PROXY_HTTP_PORT}/health" || echo "health check failed"

echo "=== $(date -u) DONE ==="
