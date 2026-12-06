#!/usr/bin/env bash
# Run Terraform for infra/root against one profile from environments/profiles/.
#   infra/root/scripts/root_terraform.sh ENVIRONMENT init|plan|apply|output [TERRAFORM_ARGS...]
# init reads the state bucket, key, and region from the environment's facts; every command gets var.environment.
# plan and apply also load env.json inputs through the deployer CLI, so build it first (corepack yarn deploy:build).
set -euo pipefail

[[ $# -ge 2 ]] || { echo 'usage: root_terraform.sh ENVIRONMENT COMMAND [TERRAFORM_ARGS...]' >&2; exit 2; }
environment=$1
command=$2
shift 2
root=$(cd "$(dirname "$0")/.." && pwd -P)
[[ $environment =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Invalid environment: $environment" >&2; exit 2; }
facts=$(jq -ce . "$root/../../environments/profiles/$environment.json")

if [[ -z ${AWS_PROFILE:-} && -z ${AWS_ACCESS_KEY_ID:-} ]]; then
  AWS_PROFILE=$(jq -er .profile <<< "$facts")
  export AWS_PROFILE
fi
export TF_VAR_environment=$environment
if [[ $command == init ]]; then
  exec terraform -chdir="$root" init -reconfigure -input=false \
    -backend-config="bucket=$(jq -er .rootStateBucket <<< "$facts")" \
    -backend-config="key=$(jq -er .rootStateKey <<< "$facts")" \
    -backend-config="region=$(jq -er .region <<< "$facts")" "$@"
fi
if [[ $command != validate && $command != fmt ]]; then
  if ! jq -e --arg bucket "$(jq -er .rootStateBucket <<< "$facts")" \
    --arg key "$(jq -er .rootStateKey <<< "$facts")" \
    --arg region "$(jq -er .region <<< "$facts")" \
    '.backend.type == "s3" and .backend.config.bucket == $bucket and .backend.config.key == $key and .backend.config.region == $region' \
    "$root/.terraform/terraform.tfstate" >/dev/null 2>&1; then
    echo "Run root_terraform.sh $environment init before $command; the local backend is configured for another environment or is missing." >&2
    exit 2
  fi
fi
if [[ $command == plan || $command == apply ]]; then
  export TARGET_ENVIRONMENT=$environment
  unset ALERTS_ONCALL_SNS_URL
  # shellcheck source=deployer/bash/shared/load_deploy_env.sh
  source "$root/../../deployer/bash/shared/load_deploy_env.sh" ALERTS_ONCALL_SNS_URL
  export TF_VAR_alerts_oncall_sns_url=${ALERTS_ONCALL_SNS_URL:-}
fi
exec terraform -chdir="$root" "$command" "$@"
