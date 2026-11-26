#!/usr/bin/env bash
# Run from any directory before building yarn-project/resolver-service/Dockerfile.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
[[ $# -eq 0 || ( $# -eq 1 && $1 == --dependencies-ready ) ]] || {
  echo 'usage: prepare-resolver-image.sh [--dependencies-ready]' >&2
  exit 2
}

cd "$root"
if [[ ${1:-} != --dependencies-ready ]]; then
  YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deployer
  corepack yarn deploy:build
fi
corepack yarn deploy generate_l1_abis

cd "$root/yarn-project"
if [[ ${1:-} != --dependencies-ready ]]; then
  corepack yarn install --immutable
fi

"$root/noir-projects/resolver_circuit/repin.sh" --check
