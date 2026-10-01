# Source this file to export deployment inputs from SSM into the current shell:
#   source tools/deploy/bash/shared/load_deploy_env.sh [TARGET=]NAME...
# It needs TARGET_ENVIRONMENT and AWS credentials; a set STACK_ID is looked up first.
# See infra/root/scripts/load_env.mjs and the catalog in infra/root/env.json.

_deploy_env_script=$(node "$(dirname "${BASH_SOURCE[0]}")/../../../../infra/root/scripts/load_env.mjs" "$@") || {
  unset _deploy_env_script
  return 1
}
eval "$_deploy_env_script"
unset _deploy_env_script
