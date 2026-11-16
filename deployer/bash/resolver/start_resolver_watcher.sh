#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'usage: start_resolver_watcher FOUNDATION_OUTPUT_JSON RUNTIME_OUTPUT_JSON' >&2
  exit 2
fi

foundation_file=$1
runtime_file=$2
instance=$(jq -er '.watcher_instance_id.value' "$runtime_file")

# Check versions, not values. The gateway and watcher load these at process start.
for name in db-url circuit-key l1-rpc-url l2-account; do
  secret=$(jq -er --arg name "$name" '.secret_arns.value[$name]' "$foundation_file")
  aws secretsmanager get-secret-value --secret-id "$secret" \
    --query VersionId --output text --no-cli-pager >/dev/null
done
for name in aztec_node_url_parameter sdn_url_parameter; do
  parameter=$(jq -er --arg name "$name" '.[$name].value' "$runtime_file")
  aws ssm get-parameter --name "$parameter" \
    --query Parameter.Value --output text --no-cli-pager >/dev/null
done

# The watcher opens its store through the RDS proxy at startup and exits if the proxy cannot reach the database yet,
# which lasts a few minutes after the proxy is created. systemd would restart it, but the start would look healthy.
proxy=$(jq -er '.db_proxy_endpoint.value' "$runtime_file")
proxy=${proxy%%.*}
proxy_ready=false
for _ in $(seq 1 60); do
  if aws rds describe-db-proxy-targets --db-proxy-name "$proxy" --output json --no-cli-pager |
    jq -e '(.Targets | length) > 0 and all(.Targets[]; .TargetHealth.State == "AVAILABLE")' >/dev/null; then
    proxy_ready=true
    break
  fi
  sleep 10
done
[[ $proxy_ready == true ]] || {
  echo "RDS proxy $proxy has no available database target" >&2
  exit 1
}

aws ec2 wait instance-status-ok --instance-ids "$instance"

ping_status=Offline
for _ in $(seq 1 30); do
  ping_status=$(aws ssm describe-instance-information \
    --filters "Key=InstanceIds,Values=$instance" \
    --query 'InstanceInformationList[0].PingStatus' \
    --output text --no-cli-pager)
  [[ $ping_status == Online ]] && break
  sleep 10
done
[[ $ping_status == Online ]] || {
  echo "Watcher instance $instance did not register with SSM" >&2
  exit 1
}

# The host reads its release only on service start, so a runtime update onto a running watcher must restart it.
# Old release images fill the root disk. Prune them before the restart, while the running watcher keeps its image.
parameters=$(jq -nc '{commands: [
  "set -e",
  "mountpoint -q /var/lib/oxide-resolver",
  "systemctl enable oxide-resolver-watcher.service",
  "docker image prune -af || true",
  "systemctl restart oxide-resolver-watcher.service",
  "for attempt in $(seq 1 36); do curl -fsS http://127.0.0.1:8081/health >/dev/null && exit 0; sleep 5; done",
  "journalctl -u oxide-resolver-watcher.service -n 20 --no-pager >&2",
  "exit 1"
]}')
command_id=$(aws ssm send-command --instance-ids "$instance" \
  --document-name AWS-RunShellScript --parameters "$parameters" \
  --query 'Command.CommandId' --output text --no-cli-pager)

# `aws ssm wait command-executed` gives up after about 100 seconds; the health wait can take longer.
status=Pending
for _ in $(seq 1 60); do
  status=$(aws ssm get-command-invocation --command-id "$command_id" \
    --instance-id "$instance" --query Status --output text --no-cli-pager 2>/dev/null || echo Pending)
  case $status in Success|Failed|Cancelled|TimedOut|Undeliverable|Terminated) break ;; esac
  sleep 5
done
[[ $status == Success ]] || {
  echo "Watcher did not become healthy (SSM status $status)" >&2
  aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
    --query StandardErrorContent --output text --no-cli-pager >&2 || true
  exit 1
}

echo "Watcher service is healthy on $instance"
