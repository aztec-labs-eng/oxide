# Source this file to export manifest-owned deployment inputs into the current shell:
#   source tools/deploy/bash/shared/load_deploy_env.sh [TARGET=]NAME...
# It needs TARGET_ENVIRONMENT and AWS credentials; unit inputs need STACK_ID.
# See infra/root/scripts/load_env.mjs and infra/{root,relayer,resolver,tee}/env.json.

_deploy_env_script=$(node "$(dirname "${BASH_SOURCE[0]}")/../../../../infra/root/scripts/load_env.mjs" "$@") || {
  unset _deploy_env_script
  return 1
}
eval "$_deploy_env_script"
unset _deploy_env_script
