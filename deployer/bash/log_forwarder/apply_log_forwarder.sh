#!/usr/bin/env bash
set -euo pipefail

usage() { echo 'usage: apply_log_forwarder.sh OUT_DIR plan | OUT_DIR apply [FLEET_ID...]' >&2; exit 2; }
[[ $# -ge 2 ]] || usage
output_dir=$1
phase=$2
shift 2
[[ $phase == apply || ($phase == plan && $# == 0) ]] || usage
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Invalid environment: $TARGET_ENVIRONMENT" >&2; exit 2; }

root=$(cd "$(dirname "$0")/../../.." && pwd -P)
profile=$(jq -ce . "$root/environments/profiles/$TARGET_ENVIRONMENT.json")
account=$(jq -er .accountId <<< "$profile")
caller=$(aws sts get-caller-identity --query Account --output text)
[[ $caller == "$account" ]] || { echo "The AWS credentials select account $caller, not $account." >&2; exit 1; }
mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd -P)
plan="$output_dir/log-forwarder-$TARGET_ENVIRONMENT.tfplan"
[[ $phase == plan || -f $plan ]] || { echo "$plan is missing; run the plan phase first." >&2; exit 1; }

forwarder="$root/infra/log-forwarder"
export TF_DATA_DIR="$output_dir/.terraform-log-forwarder" TF_IN_AUTOMATION=1
terraform -chdir="$forwarder" init -reconfigure -input=false \
  -backend-config="bucket=$(jq -er .rootStateBucket <<< "$profile")" \
  -backend-config="key=oxide/$TARGET_ENVIRONMENT/log-forwarder/terraform.tfstate" \
  -backend-config="region=$(jq -er .region <<< "$profile")"
if [[ $phase == plan ]]; then
  rm -f -- "$plan"
  exec terraform -chdir="$forwarder" plan -input=false -lock-timeout=5m \
    -var="environment=$TARGET_ENVIRONMENT" -out="$plan"
fi
terraform -chdir="$forwarder" apply -input=false -lock-timeout=5m "$plan"
[[ $# -gt 0 ]] || exit 0

arn_parameter="$(jq -er .ssmRoot <<< "$profile")/$TARGET_ENVIRONMENT/shared/otel/log-forwarder-arn"
arn=$(aws ssm get-parameter --name "$arn_parameter" --query Parameter.Value --output text)
# shellcheck source=deployer/bash/shared/load_deploy_env.sh
source "$root/deployer/bash/shared/load_deploy_env.sh" TEE_STATE_BUCKET ENCLAVE_RELEASE_BUCKET=RELEASE_BUCKET
for fleet_id in "$@"; do
  fleet_dir="$output_dir/$fleet_id"
  bash "$root/deployer/bash/tee/apply_tee.sh" platform "$fleet_id" "$fleet_dir" plan
  TF_DATA_DIR="$fleet_dir/.terraform-platform" terraform -chdir="$root/infra/tee/platform" \
    show -json "$fleet_dir/platform.tfplan" | jq -e --arg arn "$arn" '
      all(.resource_changes[]?; .change.actions == ["no-op"] or .change.actions == ["read"]) and
      all(.output_changes | to_entries[] | select(.key != "log_forwarder_arn"); .value.actions == ["no-op"]) and
      .output_changes.log_forwarder_arn.after == $arn' > /dev/null || {
    echo "The platform plan of $fleet_id changes more than log_forwarder_arn, or does not set it to $arn." \
      "Review $fleet_dir/platform.tfplan and apply it with apply_tee.sh platform." >&2
    exit 1
  }
  bash "$root/deployer/bash/tee/apply_tee.sh" platform "$fleet_id" "$fleet_dir" apply-plan
done
