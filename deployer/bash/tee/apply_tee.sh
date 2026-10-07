#!/usr/bin/env bash
# Initialize, plan, and apply one prepared TEE Terraform root.
set -euo pipefail

usage() {
  echo 'usage: apply_tee.sh platform|services|releases FLEET_ID OUT_DIR [all|plan|apply-plan|outputs] [registrar-count: 0|1]' >&2
  exit 2
}

[[ $# -ge 3 && $# -le 5 ]] || usage
stage=$1
fleet_id=$2
output_dir=$3
phase=${4:-all}
registrar_count=${5:-0}

[[ $stage == platform || $stage == services || $stage == releases ]] || usage
[[ $phase == all || $phase == plan || $phase == apply-plan || $phase == outputs ]] || usage
[[ $registrar_count == 0 || $registrar_count == 1 ]] || usage
[[ $stage == services || $registrar_count == 0 ]] || usage
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${TEE_STATE_BUCKET:?TEE_STATE_BUCKET is required}"

root=$(cd "$(dirname "$0")/../../.." && pwd -P)
[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Invalid environment: $TARGET_ENVIRONMENT" >&2; exit 2; }
region=$(jq -er .region "$root/environments/profiles/$TARGET_ENVIRONMENT.json")
project="$root/infra/tee/$stage"
mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd -P)
umask 077

# The helper resolves the selected catalog records and writes temporary inputs.
if [[ $phase == outputs ]]; then export TEE_OUTPUTS_ONLY=1; fi
bash "$root/deployer/bash/tee/prepare_tee_tfvars.sh" \
  "$stage" "$fleet_id" "$output_dir" "$registrar_count"

name=$stage
if [[ $stage == services ]]; then name="services-$registrar_count"; fi
vars="$output_dir/$name.tfvars.json"
identity="$output_dir/$name.identity"
plan="$output_dir/$name.tfplan"
plan_input_sha="$output_dir/$name.plan-input-sha256"

IFS= read -r fleet_id < "$identity"
state_key="tee/$TARGET_ENVIRONMENT/$fleet_id/$stage/terraform.tfstate"
inputs_sha=$(cat "$identity" "$vars" | shasum -a 256 | cut -d ' ' -f 1)

export TF_DATA_DIR="$output_dir/.terraform-$stage"
export TF_IN_AUTOMATION=1
terraform -chdir="$project" init -reconfigure -input=false \
  -backend-config="bucket=$TEE_STATE_BUCKET" -backend-config="region=$region" -backend-config="key=$state_key"

if [[ $phase == outputs ]]; then
  terraform -chdir="$project" output -json > "$output_dir/$stage-outputs.json"
  exit 0
fi

if [[ $phase != apply-plan ]]; then
  rm -f -- "$plan" "$plan_input_sha"
  terraform -chdir="$project" validate
  terraform -chdir="$project" plan -input=false -lock-timeout=5m \
    -var-file="$vars" -out="$plan"
  printf '%s\n' "$inputs_sha" > "$plan_input_sha"
  if [[ $phase == plan ]]; then
    echo "Saved $plan"
    exit 0
  fi
else
  [[ -f $plan && -f $plan_input_sha ]] || { echo "Saved $stage plan is missing" >&2; exit 1; }
  [[ $(cat "$plan_input_sha") == "$inputs_sha" ]] || {
    echo 'Saved plan does not match the prepared inputs' >&2
    exit 1
  }
fi

if [[ $stage == releases ]]; then
  # The services root names the cluster and services; its outputs are written before the releases stage runs.
  [[ -f $output_dir/services-outputs.json ]] || { echo 'services-outputs.json is missing; apply services first' >&2; exit 1; }
  cluster=$(jq -er '.cluster_name.value' "$output_dir/services-outputs.json")
  registrar=$(jq -er '.registrar_service_name.value' "$output_dir/services-outputs.json")
  registrar_counts() {
    aws ecs describe-services --cluster "$cluster" --services "$registrar" \
      --query 'services[0].[desiredCount,runningCount]' --output text
  }
  read -r desired running <<< "$(registrar_counts)"
  # A fleet's first registrar task starts a minute or two after the services stage asks for it.
  if [[ $desired == 1 && $running == 0 ]]; then
    aws ecs wait services-stable --cluster "$cluster" --services "$registrar"
    read -r desired running <<< "$(registrar_counts)"
  fi
  if [[ $desired != 1 || ! $running =~ ^[0-9]+$ || $running -lt 1 ]]; then
    echo 'Registrar must be running before creating the host pool' >&2
    exit 1
  fi
fi

terraform -chdir="$project" apply -input=false -lock-timeout=5m "$plan"
terraform -chdir="$project" output -json > "$output_dir/$stage-outputs.json"
