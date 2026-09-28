#!/usr/bin/env bash
# Initialize, plan, and apply one prepared TEE Terraform root.
set -euo pipefail

usage() {
  echo 'usage: apply_tee.sh platform|services|releases RECEIPT_REFERENCE_JSON_OR_FILE OUT_DIR [all|plan|apply-plan|outputs] [registrar-count: 0|1]' >&2
  exit 2
}

[[ $# -ge 3 && $# -le 5 ]] || usage
stage=$1
reference=$2
output_dir=$3
phase=${4:-all}
registrar_count=${5:-0}

[[ $stage == platform || $stage == services || $stage == releases ]] || usage
[[ $phase == all || $phase == plan || $phase == apply-plan || $phase == outputs ]] || usage
[[ $registrar_count == 0 || $registrar_count == 1 ]] || usage
[[ $stage == services || $registrar_count == 0 ]] || usage

root=$(cd "$(dirname "$0")/../../../.." && pwd -P)
project="$root/infra/tee/$stage"
mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd -P)
umask 077

# The helper owns receipt verification and Terraform variable generation.
bash "$root/tools/deploy/bash/tee/prepare_tee_tfvars.sh" \
  "$stage" "$reference" "$output_dir" "$registrar_count"

name=$stage
if [[ $stage == services ]]; then name="services-$registrar_count"; fi
vars="$output_dir/$name.tfvars.json"
identity="$output_dir/$name.identity"
plan="$output_dir/$name.tfplan"
plan_input_sha="$output_dir/$name.plan-input-sha256"

IFS= read -r fleet_id < "$identity"
state_key="tee/dev/$fleet_id/$stage/terraform.tfstate"
inputs_sha=$(cat "$identity" "$vars" | shasum -a 256 | cut -d ' ' -f 1)

export TF_DATA_DIR="$output_dir/.terraform-$stage"
export TF_IN_AUTOMATION=1
terraform -chdir="$project" init -reconfigure -input=false \
  -backend-config="key=$state_key"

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

if [[ $stage == services && $registrar_count == 1 ]]; then
  terraform -chdir="$project" output -json > "$output_dir/services-outputs.json"
  bash "$root/tools/deploy/bash/shared/seed_env_secrets.sh" \
    "$root/infra/tee/env.json" "$output_dir/services-outputs.json" \
    --require TEE_REGISTRAR_FUNDED_KEYS
fi

if [[ $stage == releases ]]; then
  service_counts=$(aws ecs describe-services \
    --cluster "oxide-tee-$fleet_id-fleet" \
    --services "oxide-tee-$fleet_id-registrar" \
    --query 'services[0].[desiredCount,runningCount]' --output text)
  read -r desired running <<< "$service_counts"
  if [[ $desired != 1 || ! $running =~ ^[0-9]+$ || $running -lt 1 ]]; then
    echo 'Registrar must be running before creating the host pool' >&2
    exit 1
  fi
fi

terraform -chdir="$project" apply -input=false -lock-timeout=5m "$plan"
terraform -chdir="$project" output -json > "$output_dir/$stage-outputs.json"
