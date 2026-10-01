#!/usr/bin/env bash
# Run Terraform for infra/root against one environment from env.json.
#   infra/root/scripts/root_terraform.sh ENVIRONMENT init|plan|apply|output [TERRAFORM_ARGS...]
# init reads the state bucket and region from the environment's facts; every command gets var.environment.
set -euo pipefail

[[ $# -ge 2 ]] || { echo 'usage: root_terraform.sh ENVIRONMENT COMMAND [TERRAFORM_ARGS...]' >&2; exit 2; }
environment=$1
command=$2
shift 2
root=$(cd "$(dirname "$0")/.." && pwd -P)
facts=$(jq -ce --arg e "$environment" '.environments[$e] // error("env.json has no environment " + $e)' "$root/env.json")

export AWS_PROFILE=${AWS_PROFILE:-$(jq -er .profile <<< "$facts")}
export TF_VAR_environment=$environment
if [[ $command == init ]]; then
  exec terraform -chdir="$root" init -reconfigure -input=false \
    -backend-config="bucket=$(jq -er .rootStateBucket <<< "$facts")" \
    -backend-config="region=$(jq -er .region <<< "$facts")" "$@"
fi
exec terraform -chdir="$root" "$command" "$@"
