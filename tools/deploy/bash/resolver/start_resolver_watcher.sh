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
for name in db-url circuit-key l1-rpc-url aztec-node-url l2-account-secret l2-account-salt; do
  secret=$(jq -er --arg name "$name" '.secret_arns.value[$name]' "$foundation_file")
  aws secretsmanager get-secret-value --secret-id "$secret" \
    --query VersionId --output text --no-cli-pager >/dev/null
done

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

parameters=$(jq -nc '{commands: [
  "set -e",
  "mountpoint -q /var/lib/oxide-resolver",
  "test -f /etc/oxide/resolver.env",
  "systemctl enable --now oxide-resolver-watcher.service",
  "systemctl is-active --quiet oxide-resolver-watcher.service"
]}')
command_id=$(aws ssm send-command --instance-ids "$instance" \
  --document-name AWS-RunShellScript --parameters "$parameters" \
  --query 'Command.CommandId' --output text --no-cli-pager)

aws ssm wait command-executed --command-id "$command_id" --instance-id "$instance"
status=$(aws ssm get-command-invocation --command-id "$command_id" \
  --instance-id "$instance" --query Status --output text --no-cli-pager)
[[ $status == Success ]] || {
  echo "Watcher start command failed with status $status" >&2
  exit 1
}

echo "Watcher service is active on $instance"
