#!/usr/bin/env bash
# Fleet host boot staging: turns a fresh ASG instance into a serving enclave host. Run once by the
# per-version launch template's user-data after it writes /etc/default/oxide-tee-fleet and unpacks
# the boot bundle (this script + agents + the systemd units) from S3.
#
# Unlike the retired SSM staging flow, the host never builds the EIF: it downloads the exact
# artifact the deploy measured locally, so the running PCR0 is the allow-listed one by construction.
#
# Consumes /etc/default/oxide-tee-fleet:
#   DEPLOYMENT_ENV_NAME VERSION AWS_DEFAULT_REGION      identity + region
#   EIF_S3_URI EIF_SHA256                    the artifact to run
#   PROXY_IMAGE_URI                          tee-proxy bundle image in ECR
#   CLOUDMAP_SERVICE_ID ASG_NAME             handles for the probe/drain agents
#   LAUNCH_HOOK_NAME DRAIN_HOOK_NAME         lifecycle hook names
#   PROXY_HTTP_PORT (8080)  DRAIN_GRACE_SECONDS (240)
set -euxo pipefail

BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source /etc/default/oxide-tee-fleet
export AWS_DEFAULT_REGION

imds() {
  local token
  token="$(curl -sf -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')"
  curl -sf -H "X-aws-ec2-metadata-token: ${token}" "http://169.254.169.254/latest/meta-data/$1"
}

# A failed boot is unrecoverable for this instance: ABANDON the launch hook so the ASG replaces it
# now instead of when the hook idles out (~2h). Replacement is the retry.
abandon_on_failure() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    local instance_id
    instance_id="$(imds instance-id)" &&
      aws autoscaling complete-lifecycle-action \
        --auto-scaling-group-name "$ASG_NAME" \
        --lifecycle-hook-name "$LAUNCH_HOOK_NAME" \
        --instance-id "$instance_id" \
        --lifecycle-action-result ABANDON || true
  fi
}
trap abandon_on_failure EXIT

: "${EIF_S3_URI:?}" "${EIF_SHA256:?}" "${PROXY_IMAGE_URI:?}"
PROXY_HTTP_PORT="${PROXY_HTTP_PORT:-8080}"
BRIDGE_TCP_PORT="${BRIDGE_TCP_PORT:-5001}"
BRIDGE_VSOCK_CID="${BRIDGE_VSOCK_CID:-16}"
BRIDGE_VSOCK_PORT="${BRIDGE_VSOCK_PORT:-5000}"

# Enclave sizing: the host keeps a fixed reservation, the enclave takes everything else.
HOST_RESERVED_MIB=3072
HOST_RESERVED_CPUS=2
TOTAL_MIB="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)"
TOTAL_CPUS="$(awk -F- '{print $NF + 1}' /sys/devices/system/cpu/present)"
ENCLAVE_MEMORY_MIB=$((TOTAL_MIB - HOST_RESERVED_MIB))
ENCLAVE_CPU_COUNT=$((TOTAL_CPUS - HOST_RESERVED_CPUS))

# EIF from S3, checked against the deploy-time measurement.
mkdir -p /var/lib/oxide-tee
aws s3 cp "$EIF_S3_URI" /var/lib/oxide-tee/oxide-tee.eif --no-progress
echo "${EIF_SHA256}  /var/lib/oxide-tee/oxide-tee.eif" | sha256sum -c -

tee /etc/nitro_enclaves/allocator.yaml >/dev/null <<EOF
---
memory_mib: ${ENCLAVE_MEMORY_MIB}
cpu_count: ${ENCLAVE_CPU_COUNT}
EOF
systemctl start nitro-enclaves-allocator

# Proxy bundle out of its image ('docker create' materialises the fs without running it).
aws ecr get-login-password | docker login --username AWS --password-stdin "${PROXY_IMAGE_URI%%/*}"
docker pull "$PROXY_IMAGE_URI"
rm -rf /opt/oxide-tee-proxy
mkdir -p /opt/oxide-tee-proxy
cid="$(docker create "$PROXY_IMAGE_URI")"
docker cp "${cid}:/app/dest" /opt/oxide-tee-proxy/dest
docker cp "${cid}:/app/package.json" /opt/oxide-tee-proxy/package.json
docker rm "$cid"

tee /etc/default/oxide-tee-proxy >/dev/null <<EOF
OXIDE_PROXY_HTTP_PORT=${PROXY_HTTP_PORT}
OXIDE_PROXY_TCP_HOST=127.0.0.1
OXIDE_PROXY_TCP_PORT=${BRIDGE_TCP_PORT}
EOF
tee /etc/default/oxide-tee-vsock-bridge >/dev/null <<EOF
OXIDE_BRIDGE_TCP_PORT=${BRIDGE_TCP_PORT}
OXIDE_BRIDGE_VSOCK_CID=${BRIDGE_VSOCK_CID}
OXIDE_BRIDGE_VSOCK_PORT=${BRIDGE_VSOCK_PORT}
EOF
tee /etc/default/oxide-tee-enclave >/dev/null <<EOF
ENCLAVE_CPU_COUNT=${ENCLAVE_CPU_COUNT}
ENCLAVE_MEMORY_MIB=${ENCLAVE_MEMORY_MIB}
EOF

mkdir -p /opt/oxide-tee-fleet
install -m 0755 "${BUNDLE_DIR}/fleet_probe.sh" /opt/oxide-tee-fleet/fleet_probe.sh
install -m 0755 "${BUNDLE_DIR}/fleet_drain.sh" /opt/oxide-tee-fleet/fleet_drain.sh
install -m 0644 "${BUNDLE_DIR}/fleet_attestation.mjs" /opt/oxide-tee-fleet/fleet_attestation.mjs
for unit in oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy oxide-tee-probe oxide-tee-drain oxide-tee-journal-export; do
  install -m 0644 "${BUNDLE_DIR}/systemd/${unit}.service" /etc/systemd/system/
done
install -m 0644 "${BUNDLE_DIR}/systemd/oxide-tee-probe.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy oxide-tee-drain oxide-tee-probe.timer oxide-tee-journal-export

# Ship the oxide-tee-* journals + this boot's user-data log to CloudWatch. journal.log is what the
# journal-export unit materialises (the agent reads files only); logrotate keeps it bounded.
mkdir -p /var/log/oxide-tee
tee /etc/logrotate.d/oxide-tee >/dev/null <<EOF
/var/log/oxide-tee/journal.log {
  daily
  rotate 7
  copytruncate
  compress
  missingok
  notifempty
}
EOF
tee /etc/oxide-tee-cloudwatch.json >/dev/null <<EOF
{
  "agent": { "run_as_user": "root" },
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          {
            "file_path": "/var/log/oxide-tee/journal.log",
            "log_group_name": "/oxide/${DEPLOYMENT_ENV_NAME}/tee-host",
            "log_stream_name": "${VERSION}/{instance_id}/journal",
            "timezone": "UTC"
          },
          {
            "file_path": "/var/log/cloud-init-output.log",
            "log_group_name": "/oxide/${DEPLOYMENT_ENV_NAME}/tee-host",
            "log_stream_name": "${VERSION}/{instance_id}/boot",
            "timezone": "UTC"
          }
        ]
      }
    }
  }
}
EOF
systemctl start oxide-tee-journal-export
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:/etc/oxide-tee-cloudwatch.json

# Enclave first so the bridge has a live VSOCK peer to dial. The drain agent starts here too — it
# has no dependency on the identity capture below, and must exist even if that capture fails.
systemctl start oxide-tee-enclave
sleep 5
systemctl start oxide-tee-vsock-bridge oxide-tee-proxy oxide-tee-drain

ok=
for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:${PROXY_HTTP_PORT}/health" | grep -q OK; then ok=1; break; fi
  sleep 5
done
test -n "$ok" || { echo "proxy /health never came up" >&2; exit 1; }

# Capture the boot enclave's identity. The probe compares later attestations against this: a changed
# pubkey means the enclave restarted with fresh keys — a dead identity that must be replaced, since
# the registered keys died with the old enclave's memory.
ok=
for _ in $(seq 1 60); do
  if PROXY_HTTP_PORT="$PROXY_HTTP_PORT" /usr/bin/node /opt/oxide-tee-fleet/fleet_attestation.mjs \
      > /var/lib/oxide-tee/boot-identity; then
    ok=1
    break
  fi
  sleep 5
done
test -n "$ok" || { echo "enclave never answered getAttestation" >&2; exit 1; }
test -s /var/lib/oxide-tee/boot-identity

systemctl start oxide-tee-probe.timer
echo "fleet host staged: $(cat /var/lib/oxide-tee/boot-identity)"
