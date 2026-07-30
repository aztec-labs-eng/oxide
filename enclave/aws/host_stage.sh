#!/usr/bin/env bash
# Host-side enclave staging — the single source of truth for turning a pushed
# oxide-tee image into a running enclave on a Nitro host. Shipped to the host and
# run over SSM by the per-version enclave step (steps/enclave.ts). Idempotent:
# safe to re-run on a live host.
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
#   ::oxide-host-deploy::{"pcr0":"…","eifSha256":"…","nitroCliVersion":"…"}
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
sudo systemctl start nitro-enclaves-allocator

# Build the EIF — measurements.json is where PCR0 falls out.
sudo mkdir -p /var/lib/oxide-tee
sudo nitro-cli build-enclave \
  --docker-uri oxide-tee-enclave:latest \
  --output-file /var/lib/oxide-tee/oxide-tee.eif \
  | sudo tee /var/lib/oxide-tee/measurements.json
PCR0="$(sudo jq -r '.Measurements.PCR0' /var/lib/oxide-tee/measurements.json)"
EIF_SHA="$(sudo sha256sum /var/lib/oxide-tee/oxide-tee.eif | awk '{print $1}')"

# nitro-cli ships the kernel/init blobs build-enclave packages into the EIF, so its version is as much
# a PCR0 input as the image is. Reported as the RPM version-release, which is also what the launch
# template pins on.
NITRO_CLI_VERSION="$(rpm -q --queryformat '%{VERSION}-%{RELEASE}' aws-nitro-enclaves-cli)"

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

echo "::oxide-host-deploy::{\"pcr0\":\"${PCR0}\",\"eifSha256\":\"${EIF_SHA}\",\"nitroCliVersion\":\"${NITRO_CLI_VERSION}\"}" >&3
