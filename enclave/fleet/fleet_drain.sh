#!/usr/bin/env bash
# Two-phase drain agent (oxide-tee-drain.service). Polls the instance's ASG target lifecycle state;
# when scale-in selects this instance (Terminating:Wait), it:
#   1. flags the Cloud Map record DRAINING=true — routers stop advertising this identity for new
#      attestations but keep resolving sealed calls already addressed to it,
#   2. waits out the grace window (router discovery cache + the longest legal request),
#   3. deregisters from Cloud Map, lingers past the routers' cache TTL, then releases the
#      termination hook — so no router still resolves this IP when the instance dies.
# Clients that race past the grace window recover via re-fetch + re-seal; the drain only has to make
# that rare, not impossible.
set -uo pipefail

source /etc/default/oxide-tee-fleet
export AWS_DEFAULT_REGION
DRAIN_GRACE_SECONDS="${DRAIN_GRACE_SECONDS:-240}"
# Linger after deregistering so router snapshots (polled every DISCOVERY_INTERVAL_MS, 10s, router.ts)
# forget this IP before it dies. Prod must exceed that interval + Cloud Map propagation; test deployment envs run
# 0 and accept the race.
DEREGISTER_SETTLE_SECONDS="${DEREGISTER_SETTLE_SECONDS:-30}"

imds() {
  local token
  token="$(curl -sf -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')"
  curl -sf -H "X-aws-ec2-metadata-token: ${token}" "http://169.254.169.254/latest/meta-data/$1"
}

INSTANCE_ID="$(imds instance-id)"

while true; do
  state="$(imds autoscaling/target-lifecycle-state || true)"
  [ "$state" = "Terminated" ] && break
  sleep 10
done

echo "scale-in selected ${INSTANCE_ID}; draining for ${DRAIN_GRACE_SECONDS}s" >&2

# Phase 1: stop advertising. Re-register with DRAINING=true, preserving the registrar-written
# attributes. Skip if the instance never made it into Cloud Map.
attrs="$(aws servicediscovery get-instance --service-id "$CLOUDMAP_SERVICE_ID" --instance-id "$INSTANCE_ID" \
  --query 'Instance.Attributes' --output json 2>/dev/null || true)"
if [ -n "$attrs" ] && [ "$attrs" != "null" ]; then
  merged="$(printf '%s' "$attrs" | jq -c '. + {DRAINING: "true"}')"
  aws servicediscovery register-instance --service-id "$CLOUDMAP_SERVICE_ID" --instance-id "$INSTANCE_ID" \
    --attributes "$merged" >/dev/null
  sleep "$DRAIN_GRACE_SECONDS"
  aws servicediscovery deregister-instance --service-id "$CLOUDMAP_SERVICE_ID" --instance-id "$INSTANCE_ID" >/dev/null || true
  sleep "$DEREGISTER_SETTLE_SECONDS"
fi

aws autoscaling complete-lifecycle-action \
  --auto-scaling-group-name "$ASG_NAME" \
  --lifecycle-hook-name "$DRAIN_HOOK_NAME" \
  --instance-id "$INSTANCE_ID" \
  --lifecycle-action-result CONTINUE || true
echo "drain complete; released termination hook" >&2
