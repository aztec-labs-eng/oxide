#!/usr/bin/env bash
# Restarts the snapshot service on its release, then checks the host, the public URL and the health metrics.
set -euo pipefail
[[ $# -eq 2 ]] || { echo 'usage: start_snapshot CONFIG_JSON OUT_DIR' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/snapshot_common.sh
source "$(dirname "$0")/../lib/snapshot_common.sh"
snapshot_load "$1" "$2"
snapshot_refresh_outputs runtime
runtime="$snapshot_out/runtime-outputs.json"
instance=$(jq -er '.instance_id.value | select(test("^i-[0-9a-f]+$"))' "$runtime")
image_uri=$(jq -er '.image_uri.value' "$runtime")
public_url=$(jq -er '.public_url.value' "$runtime")
sha256=$(jq -er '.archive_sha256' "$snapshot_config")
pinned_block=$(jq -er '.pinned_block' "$snapshot_config")
chain_id=$(jq -er '.l1_chain_id' "$snapshot_config")

# ssm_run COMMAND...: runs shell commands on the host and fails unless they all succeed.
ssm_run() {
  local id status
  id=$(aws ssm send-command --region "$snapshot_region" --instance-ids "$instance" \
    --document-name AWS-RunShellScript --timeout-seconds 600 \
    --parameters "$(jq -cn '{commands: $ARGS.positional}' --args 'set -e' "$@")" \
    --query Command.CommandId --output text)
  for _ in $(seq 1 120); do
    sleep 5
    status=$(aws ssm get-command-invocation --region "$snapshot_region" --command-id "$id" --instance-id "$instance" \
      --query Status --output text 2>/dev/null) || continue
    case $status in
      Success) return 0 ;;
      Pending | InProgress | Delayed) ;;
      *) return 1 ;;
    esac
  done
  return 1
}

aws ec2 wait instance-status-ok --region "$snapshot_region" --instance-ids "$instance"
for _ in $(seq 1 36); do
  online=$(aws ssm describe-instance-information --region "$snapshot_region" \
    --filters "Key=InstanceIds,Values=$instance" --query 'InstanceInformationList[0].PingStatus' --output text)
  [[ $online == Online ]] && break
  sleep 10
done
[[ $online == Online ]] || { echo "Instance did not register with SSM: $instance" >&2; exit 1; }

# The host reads its release only on service start. A first start restores the archive, which takes minutes.
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
ssm_run 'cloud-init status --wait || test $? -eq 2' 'systemctl restart --no-block oxide-snapshot.service'
serving=false
for _ in $(seq 1 90); do
  if ssm_run 'systemctl is-active --quiet oxide-snapshot.service' \
    "test \"\$(cat /run/oxide-snapshot/image-uri)\" = '$image_uri'" \
    "test -f /var/lib/oxide-snapshot/data/.restored-$sha256" \
    'curl -fsS -o /dev/null http://127.0.0.1:8080/status'; then
    serving=true
    break
  fi
  sleep 30
done
[[ $serving == true ]] || { echo 'Snapshot service did not start serving its release' >&2; exit 1; }

rpc() {
  curl -fsS --retry 5 --retry-all-errors --max-time 20 "$public_url" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[]}"
}
rpc aztec_getNodeInfo | jq -e --arg rollup "$snapshot_rollup" --argjson chain "$chain_id" \
  '(.result.rollupVersion | tostring) == $rollup and .result.l1ChainId == $chain' > /dev/null ||
  { echo "aztec_getNodeInfo at $public_url does not report rollup $snapshot_rollup on chain $chain_id" >&2; exit 1; }
rpc aztec_getBlockNumber | jq -e --argjson block "$pinned_block" '(.result | tonumber) == $block' > /dev/null ||
  { echo "aztec_getBlockNumber at $public_url does not return $pinned_block" >&2; exit 1; }

# The host probe publishes these every minute; each must report healthy after the restart.
for metric in ServiceHealthy EndpointHealthy; do
  value=
  for _ in $(seq 1 24); do
    value=$(aws cloudwatch get-metric-statistics --region "$snapshot_region" --namespace Oxide/Snapshot \
      --metric-name "$metric" --start-time "$started" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --period 60 \
      --statistics Minimum --dimensions "Name=Environment,Value=$snapshot_environment" \
      "Name=RollupVersion,Value=$snapshot_rollup" --output json |
      jq -r '.Datapoints | sort_by(.Timestamp) | last | .Minimum // empty')
    [[ $value == 1.0 || $value == 1 ]] && break
    sleep 10
  done
  [[ $value == 1.0 || $value == 1 ]] || { echo "$metric is not 1 after the restart" >&2; exit 1; }
done
echo "Snapshot $snapshot_environment/$snapshot_rollup serves block $pinned_block at $public_url"
