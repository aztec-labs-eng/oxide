# Source this file to export manifest-owned deployment inputs into the current shell:
#   source deployer/bash/shared/load_deploy_env.sh [TARGET=]NAME...
# It needs TARGET_ENVIRONMENT and AWS credentials; unit inputs need UNIT_ID, L2 inputs need ROLLUP_VERSION.
# See deployer/src/load_aws_params.ts and infra/{root,relayer,resolver,tee}/env.json.

_deploy_env_script=$(node "$(dirname "${BASH_SOURCE[0]}")/../../dist/cli.js" load_aws_params "$@") || {
  unset _deploy_env_script
  return 1
}
eval "$_deploy_env_script"
unset _deploy_env_script
