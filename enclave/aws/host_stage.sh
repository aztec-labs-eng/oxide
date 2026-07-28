#!/usr/bin/env bash
# Host-side enclave staging — the single source of truth for turning a pushed
# oxide-tee image into a running enclave on a Nitro host. Shipped to the host and
# run over SSM by the per-version enclave step (deploy/enclave-stage.sh, via
# enclave/aws/lib.sh). Idempotent: safe to re-run on a live host.
#
# Inputs (env):
#   IMAGE_URI           full ECR URI of the oxide-tee enclave image   (required)
#   PROXY_IMAGE_URI     full ECR URI of the oxide-tee-proxy image      (required)
#   UNITS_DIR           dir holding the three oxide-tee-*.service files (required)
#   AWS_DEFAULT_REGION  region for `aws ecr get-login-password`         (required)
#
# Optional knobs (defaults are the protocol wiring; keep in sync with
# enclave/systemd/*.service):
#   PROXY_HTTP_PORT=8080   BRIDGE_TCP_PORT=5001
#   BRIDGE_VSOCK_CID=16    BRIDGE_VSOCK_PORT=5000
#   HEALTH_RETRIES=60      HEALTH_INTERVAL=5
#
# On success prints one machine-readable line the caller parses:
#   ::oxide-host-deploy::{"pcr0":"…","eifSha256":"…"}
set -euxo pipefail

# Reserve stdout for the sentinel only. SSM's StandardOutputContent is truncated
# to the first 24 KB, and docker/nitro chatter (emitted before the sentinel)
# could otherwise push it out of that window. Route every operational byte to
# stderr (still captured in CloudWatch + StandardErrorContent); the final
# sentinel goes to the saved stdout on fd 3.
exec 3>&1 1>&2

: "${IMAGE_URI:?IMAGE_URI is required}"
: "${PROXY_IMAGE_URI:?PROXY_IMAGE_URI is required}"
: "${UNITS_DIR:?UNITS_DIR is required}"
: "${AWS_DEFAULT_REGION:?AWS_DEFAULT_REGION is required}"
export AWS_DEFAULT_REGION

PROXY_HTTP_PORT="${PROXY_HTTP_PORT:-8080}"
BRIDGE_TCP_PORT="${BRIDGE_TCP_PORT:-5001}"
BRIDGE_VSOCK_CID="${BRIDGE_VSOCK_CID:-16}"
BRIDGE_VSOCK_PORT="${BRIDGE_VSOCK_PORT:-5000}"
HEALTH_RETRIES="${HEALTH_RETRIES:-60}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-5}"

for unit in oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy; do
  test -f "${UNITS_DIR}/${unit}.service" || { echo "missing ${UNITS_DIR}/${unit}.service" >&2; exit 1; }
done

# Enclave sizing: the host keeps a fixed reservation, the enclave takes everything else.
HOST_RESERVED_MIB=3072
HOST_RESERVED_CPUS=2
MIN_TOTAL_MIB=7168
MIN_TOTAL_CPUS=4
TOTAL_MIB="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)"
# Count present CPUs, not `nproc`: the running allocator offlines the CPUs it holds, so nproc
# would undercount by whatever the previous allocator config claimed.
TOTAL_CPUS="$(awk -F- '{print $NF + 1}' /sys/devices/system/cpu/present)"
if [ "$TOTAL_MIB" -lt "$MIN_TOTAL_MIB" ]; then
  echo "host has ${TOTAL_MIB} MiB of RAM, need at least ${MIN_TOTAL_MIB}" >&2
  exit 1
fi
if [ "$TOTAL_CPUS" -lt "$MIN_TOTAL_CPUS" ]; then
  echo "host has ${TOTAL_CPUS} vCPUs, need at least ${MIN_TOTAL_CPUS}" >&2
  exit 1
fi
ENCLAVE_MEMORY_MIB=$(( TOTAL_MIB - HOST_RESERVED_MIB ))
ENCLAVE_CPU_COUNT=$(( TOTAL_CPUS - HOST_RESERVED_CPUS ))
echo "enclave allocation: ${ENCLAVE_CPU_COUNT} vCPUs, ${ENCLAVE_MEMORY_MIB} MiB" \
  "(host keeps ${HOST_RESERVED_CPUS} vCPUs, ${HOST_RESERVED_MIB} MiB of ${TOTAL_CPUS} vCPUs, ${TOTAL_MIB} MiB)"

# ECR login (instance-profile creds on the host) + pull both images.
aws ecr get-login-password \
  | sudo docker login --username AWS --password-stdin "${IMAGE_URI%%/*}"
sudo docker pull "$IMAGE_URI"
sudo docker tag "$IMAGE_URI" oxide-tee-enclave:latest
sudo docker pull "$PROXY_IMAGE_URI"

# Stop services + free hugepages so nitro-cli build-enclave has contiguous
# memory for EIF assembly.
sudo systemctl stop oxide-tee-proxy oxide-tee-vsock-bridge oxide-tee-enclave 2>/dev/null || true
sudo nitro-cli terminate-enclave --all 2>/dev/null || true
sudo systemctl stop nitro-enclaves-allocator 2>/dev/null || true
for f in /sys/kernel/mm/hugepages/hugepages-*kB/nr_hugepages; do
  echo 0 | sudo tee "$f" >/dev/null
done

# Build the EIF — measurements.json is where PCR0 falls out.
sudo mkdir -p /var/lib/oxide-tee
sudo nitro-cli build-enclave \
  --docker-uri oxide-tee-enclave:latest \
  --output-file /var/lib/oxide-tee/oxide-tee.eif \
  | sudo tee /var/lib/oxide-tee/measurements.json
PCR0="$(sudo jq -r '.Measurements.PCR0' /var/lib/oxide-tee/measurements.json)"
EIF_SHA="$(sudo sha256sum /var/lib/oxide-tee/oxide-tee.eif | awk '{print $1}')"

# Reserve hugepages for run-enclave. The allocator config must match the numbers the enclave
# unit passes to nitro-cli run-enclave. On a re-staged (warm) host the image pull + EIF build
# fragment physical memory and the hugepage reservation can come up short, so drop caches and
# compact before each attempt.
sudo tee /etc/nitro_enclaves/allocator.yaml >/dev/null <<EOF
---
memory_mib: ${ENCLAVE_MEMORY_MIB}
cpu_count: ${ENCLAVE_CPU_COUNT}
EOF
allocated=
for _ in 1 2 3; do
  sync
  echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
  echo 1 | sudo tee /proc/sys/vm/compact_memory >/dev/null
  if sudo systemctl start nitro-enclaves-allocator; then
    allocated=1
    break
  fi
done
test -n "$allocated" || { echo "allocator failed to reserve ${ENCLAVE_MEMORY_MIB} MiB after 3 attempts" >&2; exit 1; }

# Extract the proxy bundle from its image. `docker create` allocates the layered
# filesystem without running the entrypoint so `docker cp` can read it out.
sudo rm -rf /opt/oxide-tee-proxy
sudo mkdir -p /opt/oxide-tee-proxy
cid="$(sudo docker create "$PROXY_IMAGE_URI")"
sudo docker cp "${cid}:/app/dest" /opt/oxide-tee-proxy/dest
sudo docker cp "${cid}:/app/package.json" /opt/oxide-tee-proxy/package.json
sudo docker rm "$cid"

# Env files consumed by the proxy + vsock-bridge units.
sudo tee /etc/default/oxide-tee-proxy >/dev/null <<EOF
OXIDE_PROXY_HTTP_PORT=${PROXY_HTTP_PORT}
OXIDE_PROXY_TCP_HOST=127.0.0.1
OXIDE_PROXY_TCP_PORT=${BRIDGE_TCP_PORT}
EOF
sudo tee /etc/default/oxide-tee-vsock-bridge >/dev/null <<EOF
OXIDE_BRIDGE_TCP_PORT=${BRIDGE_TCP_PORT}
OXIDE_BRIDGE_VSOCK_CID=${BRIDGE_VSOCK_CID}
OXIDE_BRIDGE_VSOCK_PORT=${BRIDGE_VSOCK_PORT}
EOF
sudo tee /etc/default/oxide-tee-enclave >/dev/null <<EOF
ENCLAVE_CPU_COUNT=${ENCLAVE_CPU_COUNT}
ENCLAVE_MEMORY_MIB=${ENCLAVE_MEMORY_MIB}
EOF

# Install the checked-in systemd units verbatim.
sudo install -m 0644 "${UNITS_DIR}/oxide-tee-enclave.service"      /etc/systemd/system/
sudo install -m 0644 "${UNITS_DIR}/oxide-tee-vsock-bridge.service" /etc/systemd/system/
sudo install -m 0644 "${UNITS_DIR}/oxide-tee-proxy.service"        /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy

# Activate in place — an SSM command can't survive a reboot mid-invocation.
# Enclave first so the bridge has a live VSOCK peer to dial.
sudo systemctl start oxide-tee-enclave
sleep 5
sudo systemctl start oxide-tee-vsock-bridge oxide-tee-proxy

# Local /health gate before declaring success.
ok=
for _ in $(seq 1 "$HEALTH_RETRIES"); do
  if curl -sf "http://127.0.0.1:${PROXY_HTTP_PORT}/health" | grep -q OK; then ok=1; break; fi
  sleep "$HEALTH_INTERVAL"
done
test -n "$ok" || { echo "proxy /health never came up" >&2; exit 1; }

echo "::oxide-host-deploy::{\"pcr0\":\"${PCR0}\",\"eifSha256\":\"${EIF_SHA}\"}" >&3
