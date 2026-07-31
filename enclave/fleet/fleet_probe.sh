#!/usr/bin/env bash
# Enclave watchdog, fired by oxide-tee-probe.timer. Recovery-in-place is impossible — enclave keys
# live only in enclave memory — so the probe's one job is to detect a dead identity and hand the
# instance to the ASG for replacement:
#   - the attestation probe failing 3 consecutive runs  → enclave dead or hung
#   - a pubkey different from the boot capture          → enclave restarted, identity dead
# On either: mark the Cloud Map record UNHEALTHY (routers stop resolving it) and set the ASG
# instance health Unhealthy (terminate + replace through the one registration path).
set -uo pipefail

source /etc/default/oxide-tee-fleet
export AWS_DEFAULT_REGION
PROXY_HTTP_PORT="${PROXY_HTTP_PORT:-8080}"
FAILS_FILE=/var/lib/oxide-tee/probe-fails
MAX_FAILS=3

imds() {
  local token
  token="$(curl -sf -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')"
  curl -sf -H "X-aws-ec2-metadata-token: ${token}" "http://169.254.169.254/latest/meta-data/$1"
}

condemn() {
  local reason="$1" instance_id
  echo "condemning instance: ${reason}" >&2
  instance_id="$(imds instance-id)"
  # May not be in Cloud Map yet (pre-registration) — best effort.
  aws servicediscovery update-instance-custom-health-status \
    --service-id "$CLOUDMAP_SERVICE_ID" --instance-id "$instance_id" --status UNHEALTHY 2>/dev/null || true
  aws autoscaling set-instance-health --instance-id "$instance_id" --health-status Unhealthy
  exit 0
}

if ! current="$(PROXY_HTTP_PORT="$PROXY_HTTP_PORT" PROBE_TIMEOUT_MS=40000 \
    /usr/bin/node /opt/oxide-tee-fleet/fleet_attestation.mjs)"; then
  fails=$(($(cat "$FAILS_FILE" 2>/dev/null || echo 0) + 1))
  echo "$fails" > "$FAILS_FILE"
  echo "attestation probe failed (${fails}/${MAX_FAILS})" >&2
  [ "$fails" -ge "$MAX_FAILS" ] && condemn "enclave unresponsive for ${MAX_FAILS} probes"
  exit 0
fi
echo 0 > "$FAILS_FILE"

boot="$(cat /var/lib/oxide-tee/boot-identity)"
if [ "$current" != "$boot" ]; then
  condemn "enclave identity changed (restart with fresh keys): boot=${boot} live=${current}"
fi
