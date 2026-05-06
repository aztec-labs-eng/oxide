#!/usr/bin/env bash
# Build the enclave Docker image + the HTTP→VSOCK proxy locally, push both to the Nitro EC2,
# install systemd units enabled-for-boot, build a fresh EIF, then reboot. After the reboot,
# the host comes up clean: allocator reserves hugepages from a fresh, unfragmented memory
# pool, the enclave starts with the new EIF, the bridge forwards VSOCK, the proxy listens.
# Operator scripts run on the dev box (this machine) and reach the enclave via the proxy.
#
# Why reboot instead of restart-in-place: hugepage memory fragmentation. After running the
# allocator, terminating the enclave, building a new EIF, and restarting the allocator, the
# 10 GB contiguous reservation often fails. A reboot eliminates that whole class of issues.
#
# Usage:
#   set -a; source yarn-project/scripts/.env; set +a   # bridge context (PORTAL_ADDRESS, ...)
#   export TEE_HOST=ec2-user@<your-eip>                # required
#   export TEE_KEY=~/.ssh/oxide-tee-test.pem           # default if unset
#   ./enclave/aws/deploy.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENCLAVE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${ENCLAVE_DIR}/.." && pwd)"

: "${TEE_HOST:?TEE_HOST is required (e.g. ec2-user@1.2.3.4)}"
TEE_KEY="${TEE_KEY:-$HOME/.ssh/oxide-tee-test.pem}"
SSH_OPTS=(-i "${TEE_KEY}" -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-i "${TEE_KEY}" -o StrictHostKeyChecking=accept-new)

IMAGE_TAG="${IMAGE_TAG:-oxide-tee-enclave:latest}"
PROXY_HTTP_PORT="${PROXY_HTTP_PORT:-8080}"
PROXY_VSOCK_CID="${PROXY_VSOCK_CID:-16}"
PROXY_VSOCK_PORT="${PROXY_VSOCK_PORT:-5000}"
REBOOT_DEADLINE_SEC=300
HEALTH_DEADLINE_SEC=180

echo "──────────────────────────────────────────────────────────────"
echo " 1/6  Building enclave Docker image (${IMAGE_TAG})"
echo "──────────────────────────────────────────────────────────────"
( cd "${ENCLAVE_DIR}" && ./build.sh )

echo "──────────────────────────────────────────────────────────────"
echo " 2/6  Building proxy"
echo "──────────────────────────────────────────────────────────────"
( cd "${ENCLAVE_DIR}/proxy" && yarn install && yarn build )

echo "──────────────────────────────────────────────────────────────"
echo " 3/6  Packaging proxy tarball"
echo "──────────────────────────────────────────────────────────────"
PROXY_TARBALL="$(mktemp -t oxide-tee-proxy-XXXXXX.tar.gz)"
trap 'rm -f "${PROXY_TARBALL}"' EXIT
tar -C "${ENCLAVE_DIR}/proxy" -czf "${PROXY_TARBALL}" \
    dest \
    package.json
echo "  -> ${PROXY_TARBALL} ($(du -h "${PROXY_TARBALL}" | cut -f1))"

echo "──────────────────────────────────────────────────────────────"
echo " 4/6  Stop services on EC2 (free RAM for image load + EIF build)"
echo "──────────────────────────────────────────────────────────────"
# Must precede docker load: the running enclave holds 10 GB of allocator hugepages, leaving
# ~6 GB on a 16 GB box. docker load expanding ~2 GB of layers into overlay storage plus
# linuxkit later peaking at several GB during EIF assembly easily blows past that.
ssh "${SSH_OPTS[@]}" "${TEE_HOST}" '
    set -euxo pipefail
    sudo systemctl stop oxide-tee-proxy oxide-tee-vsock-bridge oxide-tee-enclave 2>/dev/null || true
    sudo systemctl reset-failed oxide-tee-vsock-bridge.service 2>/dev/null || true
    sudo nitro-cli terminate-enclave --all || true
    sudo systemctl stop nitro-enclaves-allocator
    # Stopping the allocator does not always reclaim the hugepages it reserved (kernel
    # reports them as in-use even with no userland holding them). Force the kernel to
    # drop the reservations by writing 0 to nr_hugepages for each pool size. The boot
    # invocation of the allocator after reboot will reserve fresh contiguous pages.
    for f in /sys/kernel/mm/hugepages/hugepages-*kB/nr_hugepages; do
        echo 0 | sudo tee "$f" >/dev/null
    done
    free -h | head -2
'

echo "──────────────────────────────────────────────────────────────"
echo " 5/6  Stream Docker image + SCP artifacts"
echo "──────────────────────────────────────────────────────────────"
docker save "${IMAGE_TAG}" | gzip --fast | ssh "${SSH_OPTS[@]}" "${TEE_HOST}" 'gunzip | sudo docker load'

scp "${SCP_OPTS[@]}" "${PROXY_TARBALL}" "${TEE_HOST}:/tmp/oxide-tee-proxy.tar.gz"
scp "${SCP_OPTS[@]}" "${ENCLAVE_DIR}/systemd/oxide-tee-enclave.service" \
                     "${ENCLAVE_DIR}/systemd/oxide-tee-proxy.service" \
                     "${ENCLAVE_DIR}/systemd/oxide-tee-vsock-bridge.service" \
                     "${TEE_HOST}:/tmp/"

echo "──────────────────────────────────────────────────────────────"
echo " 6/6  Stage on host, build EIF, reboot"
echo "──────────────────────────────────────────────────────────────"
ssh "${SSH_OPTS[@]}" "${TEE_HOST}" \
    "PROXY_HTTP_PORT='${PROXY_HTTP_PORT}' PROXY_VSOCK_CID='${PROXY_VSOCK_CID}' \
     PROXY_VSOCK_PORT='${PROXY_VSOCK_PORT}' IMAGE_TAG='${IMAGE_TAG}' bash -s" <<'REMOTE'
set -euxo pipefail

# socat for the host-side VSOCK→TCP bridge (Node lacks native AF_VSOCK support).
# Idempotent: dnf is a no-op when already installed.
sudo dnf install -y socat >/dev/null

# Extract proxy bundle
sudo mkdir -p /opt/oxide-tee-proxy
sudo tar -C /opt/oxide-tee-proxy -xzf /tmp/oxide-tee-proxy.tar.gz
sudo chown -R root:root /opt/oxide-tee-proxy

# Env files (overwritten every deploy — values come from the local script's vars).
sudo tee /etc/default/oxide-tee-proxy >/dev/null <<EOF
OXIDE_PROXY_HTTP_PORT=${PROXY_HTTP_PORT}
OXIDE_PROXY_TCP_HOST=127.0.0.1
OXIDE_PROXY_TCP_PORT=5001
EOF
sudo tee /etc/default/oxide-tee-vsock-bridge >/dev/null <<EOF
OXIDE_BRIDGE_TCP_PORT=5001
OXIDE_BRIDGE_VSOCK_CID=${PROXY_VSOCK_CID}
OXIDE_BRIDGE_VSOCK_PORT=${PROXY_VSOCK_PORT}
EOF

# Install all three systemd units, enable for boot, daemon-reload.
sudo install -m 0644 /tmp/oxide-tee-enclave.service     /etc/systemd/system/
sudo install -m 0644 /tmp/oxide-tee-proxy.service       /etc/systemd/system/
sudo install -m 0644 /tmp/oxide-tee-vsock-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy

# Build EIF — services are already stopped (step 4) and allocator already released its
# hugepages, so all 16 GB are available to linuxkit.
sudo mkdir -p /var/lib/oxide-tee
sudo nitro-cli build-enclave \
    --docker-uri "${IMAGE_TAG}" \
    --output-file /var/lib/oxide-tee/oxide-tee.eif | sudo tee /var/lib/oxide-tee/measurements.json

echo "── PCR0 (publish this so clients can verify the attestation out-of-band):"
sudo jq -r '.Measurements.PCR0' /var/lib/oxide-tee/measurements.json

# Cleanup tmp artifacts before the reboot.
rm -f /tmp/oxide-tee-proxy.tar.gz \
      /tmp/oxide-tee-enclave.service \
      /tmp/oxide-tee-proxy.service \
      /tmp/oxide-tee-vsock-bridge.service

echo "── staging complete; reboot will be triggered by the local deploy script"
REMOTE

echo "──────────────────────────────────────────────────────────────"
echo " 6/6  Rebooting and waiting for services to come up"
echo "──────────────────────────────────────────────────────────────"
# Detached reboot inside SSH so the local script doesn't see a propagated SIGTERM.
ssh "${SSH_OPTS[@]}" "${TEE_HOST}" \
    "sudo nohup bash -c 'sleep 2 && reboot' >/dev/null 2>&1 &" || true

echo "  reboot triggered; waiting for SSH to come back..."
sleep 15
deadline=$(( $(date +%s) + REBOOT_DEADLINE_SEC ))
while [ "$(date +%s)" -lt "$deadline" ]; do
    if ssh "${SSH_OPTS[@]}" -o ConnectTimeout=5 -o BatchMode=yes "${TEE_HOST}" 'true' 2>/dev/null; then
        echo "  SSH is back."
        break
    fi
    sleep 5
done

echo "  waiting for /health to return OK (allocator + enclave + bridge + proxy boot order)..."
deadline=$(( $(date +%s) + HEALTH_DEADLINE_SEC ))
while [ "$(date +%s)" -lt "$deadline" ]; do
    if ssh "${SSH_OPTS[@]}" -o ConnectTimeout=5 "${TEE_HOST}" \
        'curl -sf http://localhost:8080/health' 2>/dev/null | grep -q OK; then
        echo "  /health OK."
        break
    fi
    sleep 5
done

ssh "${SSH_OPTS[@]}" "${TEE_HOST}" '
    echo "── service status ──"
    sudo systemctl is-active nitro-enclaves-allocator oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy
    echo "── enclave summary ──"
    sudo nitro-cli describe-enclaves | jq ".[0] | {State, MemoryMiB, EnclaveCID}"
'

echo
echo "──────────────────────────────────────────────────────────────"
echo " Done. Drop this into yarn-project/scripts/.env on your dev box:"
echo
echo "   TEE_ENCLAVE_HTTP_URL=http://${TEE_HOST#*@}:${PROXY_HTTP_PORT}/rpc"
echo
echo " Then: cd yarn-project && yarn workspace @oxide/scripts deploy:register-enclave"
echo "──────────────────────────────────────────────────────────────"
