#!/usr/bin/env bash
# Require running services, every desired host admitted, and a healthy public router.
set -euo pipefail

[[ $# == 2 ]] || { echo 'usage: verify_tee_fleet.sh FLEET_ID OUT_DIR' >&2; exit 2; }
fleet_id=$1
output_dir=$2
rm -f -- "$output_dir/readiness.json"
# Resource names come from the Terraform outputs of the fleet's roots, never from the fleet ID.
services_outputs="$output_dir/services-outputs.json"
releases_outputs="$output_dir/releases-outputs.json"
[[ $(jq -er '.fleet_id.value' "$services_outputs") == "$fleet_id" ]] || {
  echo 'services outputs belong to another fleet' >&2; exit 1;
}
host_id=$(jq -er '.host_id.value' "$releases_outputs")
cluster=$(jq -er '.cluster_name.value' "$services_outputs")
declare -A service_names=(
  [registrar]=$(jq -er '.registrar_service_name.value' "$services_outputs")
  [router]=$(jq -er '.router_service_name.value' "$services_outputs")
)
pool_name=$(jq -er --arg id "$host_id" '.autoscaling_group_names.value[$id]' "$releases_outputs")
identity_table=$(jq -er '.identity_registry_table.value' "$services_outputs")

services=$(aws ecs describe-services --cluster "$cluster" \
  --services "${service_names[router]}" "${service_names[registrar]}" --output json)
printf '%s\n' "$services" | jq -e '.failures == [] and (.services | length == 2) and
  all(.services[]; .status == "ACTIVE" and .desiredCount > 0 and
    .runningCount == .desiredCount and .pendingCount == 0)' \
  >/dev/null || { echo 'TEE services are not running at desired count' >&2; exit 1; }

for name in registrar router; do
  service_name=${service_names[$name]}
  expected_arn=$(jq -er ".${name}_task_definition_arn.value" "$output_dir/services-outputs.json")
  expected_image=$(jq -er ".${name}_image.value" "$output_dir/services-outputs.json")
  printf '%s\n' "$services" | jq -e --arg name "$service_name" --arg arn "$expected_arn" \
    'any(.services[]; .serviceName == $name and .taskDefinition == $arn and
      (.deployments | length) == 1 and .deployments[0].status == "PRIMARY" and
      .deployments[0].rolloutState == "COMPLETED" and
      .deployments[0].taskDefinition == $arn)' >/dev/null || {
    echo "$name deployment has not completed on the selected task definition" >&2; exit 1;
  }
  definition=$(aws ecs describe-task-definition --task-definition "$expected_arn" --output json)
  printf '%s\n' "$definition" | jq -e --arg image "$expected_image" \
    '.taskDefinition.containerDefinitions | length == 1 and .[0].image == $image' \
    >/dev/null || { echo "$name task definition has the wrong image" >&2; exit 1; }
  task_list=$(aws ecs list-tasks --cluster "$cluster" --service-name "$service_name" \
    --desired-status RUNNING --output json)
  task_arns=()
  while IFS= read -r task_arn; do task_arns+=("$task_arn"); done < <(printf '%s\n' "$task_list" | jq -r '.taskArns[]')
  [[ ${#task_arns[@]} -gt 0 ]] || { echo "$name has no running tasks" >&2; exit 1; }
  tasks=$(aws ecs describe-tasks --cluster "$cluster" --tasks "${task_arns[@]}" --output json)
  desired=$(printf '%s\n' "$services" | jq -er --arg name "$service_name" '.services[] | select(.serviceName == $name) | .desiredCount')
  printf '%s\n' "$tasks" | jq -e --arg arn "$expected_arn" --argjson desired "$desired" \
    '.failures == [] and (.tasks | length) == $desired and
      all(.tasks[]; .taskDefinitionArn == $arn and .lastStatus == "RUNNING" and .desiredStatus == "RUNNING")' \
    >/dev/null || { echo "$name running tasks use a different revision" >&2; exit 1; }
done

pool=$(aws autoscaling describe-auto-scaling-groups \
  --auto-scaling-group-names "$pool_name" --output json)
desired_hosts=$(printf '%s\n' "$pool" | jq -er '.AutoScalingGroups | select(length == 1) |
  .[0].DesiredCapacity | select(. > 0)') || { echo 'Host pool has no desired capacity' >&2; exit 1; }
printf '%s\n' "$pool" | jq -e --argjson desired "$desired_hosts" '[.AutoScalingGroups[0].Instances[] |
  select(.LifecycleState == "InService" and .HealthStatus == "Healthy")] | length >= $desired' \
  >/dev/null || { echo "Host pool has fewer than $desired_hosts healthy InService hosts" >&2; exit 1; }

leases=$(aws dynamodb scan --table-name "$identity_table" --consistent-read --output json)
now_ms=$(node -p 'Date.now()')
ready_count=$(printf '%s\n' "$leases" | jq --arg id "$host_id" --argjson now "$now_ms" \
  '[.Items[] | select(.Status.S == "READY" and .ReleaseId.S == $id and
    (.LeaseExpiresAt.N | tonumber) > $now)] | length')
[[ $ready_count -ge $desired_hosts ]] || {
  echo "$ready_count of $desired_hosts hosts hold a live READY lease for the selected release" >&2; exit 1;
}

router_url=$(jq -er '.router_url.value' "$output_dir/services-outputs.json")
curl --fail --silent --show-error --max-time 20 "$router_url/health" >/dev/null
# The router balances across every READY host, and the previous release keeps serving after a rollout, so one
# probe can land on either release. Probe until the selected release answers.
reached=
for _ in $(seq 1 10); do
  probe=$(node "$(dirname "$0")/../../../yarn-project/tee-registrar/dest/probe_public.js" "$router_url/rpc")
  tee_address=$(printf '%s\n' "$probe" | jq -er '.teeAddress | select(test("^0x[0-9a-fA-F]{40}$"))')
  printf '%s\n' "$probe" | jq -e '.sealedResponse == true' >/dev/null
  now_ms=$(node -p 'Date.now()')
  if printf '%s\n' "$leases" | jq -e --arg id "$host_id" --arg address "${tee_address,,}" --argjson now "$now_ms" \
    'any(.Items[]; .Status.S == "READY" and .ReleaseId.S == $id and
      (.TeeAddress.S | ascii_downcase) == $address and (.LeaseExpiresAt.N | tonumber) > $now)' >/dev/null; then
    reached=1
    break
  fi
done
[[ -n $reached ]] || { echo 'Public sealed probe did not reach a READY host of the selected release' >&2; exit 1; }

jq -n --arg id "$host_id" --arg url "$router_url" --arg tee "$tee_address" \
  --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --argjson leases "$ready_count" \
  --arg registrar "$(jq -er '.registrar_task_definition_arn.value' "$output_dir/services-outputs.json")" \
  --arg router "$(jq -er '.router_task_definition_arn.value' "$output_dir/services-outputs.json")" \
  '{ready: true, hostReleaseId: $id, routerUrl: $url, teeAddress: $tee,
    sealedResponse: true, readyLeases: $leases, verifiedAt: $at,
    runningTaskDefinitions: {registrar: $registrar, router: $router}}' \
  > "$output_dir/readiness.json"
