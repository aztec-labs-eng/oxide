#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$root"
command=${1:-help}
shift || true
local_env="$root/yarn-project/end-to-end/src/local_deployment/.env.local"
case "$command" in
  build) exec bash deployer/local/build-images.sh ;;
  up)
    export LOG_LEVEL=${LOG_LEVEL:-warn}
    source ./aztec-toolchain.sh
    require_aztec_toolchain aztec-bb aztec-forge aztec-anvil
    export FORGE_BIN=$(command -v aztec-forge)
    export ANVIL_BIN=$(command -v aztec-anvil)
    docker info >/dev/null
    [[ -f yarn-project/end-to-end/dest/src/local_deployment/run.js ]] || {
      echo 'Run ./bootstrap.sh before starting the local deployment.' >&2
      exit 1
    }
    if [[ -z ${NOIR_EXECUTE_BINARY_PATH:-} ]]; then
      mkdir -p .context/local-tools
      export NOIR_EXECUTE_BINARY_PATH="$root/.context/local-tools/aztec-noir-execute"
      bash yarn-project/resolver-proof/scripts/install-noir-execute.sh "$NOIR_EXECUTE_BINARY_PATH"
    fi
    exec node --env-file-if-exists="$local_env" yarn-project/end-to-end/dest/src/local_deployment/run.js "$@"
    ;;
  validate) exec node --env-file-if-exists="$local_env" yarn-project/end-to-end/dest/src/local_deployment/validate.js ;;
  down|status|reset) exec node deployer/local/control.mjs "$command" ;;
  smoke) exec node yarn-project/end-to-end/dest/src/local_deployment/smoke_runner.js ;;
  logs)
    exec docker compose --env-file .context/local-deployment/compose.env -f deployer/local/compose.yaml logs -f "$@"
    ;;
  *)
    echo 'Usage: bash deployer/local/oxide.sh up [--fork-block NUMBER] [--enable-proofs] [--skip-build]'
    echo '       bash deployer/local/oxide.sh {build|validate|status|logs|down|reset|smoke}'
    ;;
esac
