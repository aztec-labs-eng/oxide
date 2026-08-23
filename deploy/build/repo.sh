#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=../util/lib.sh
source "${REPO_ROOT}/deploy/util/lib.sh"

oxide::require_packages_token

echo "== 1/6  Submodules =="
if [ ! -f l1-contracts/lib/nitro-validator/foundry.toml ]; then
  git submodule update --init --recursive l1-contracts/lib/nitro-validator
fi

echo "== 2/6  yarn install (bb + aztec + builder for codegen) =="
(cd yarn-project && corepack enable && yarn install)

echo "== 3/6  noir-projects (oxide-token contract + escape-door circuits + vks) =="
./noir-projects/bootstrap.sh

echo "== 4/6  l1-contracts (verifier codegen from vks, then forge build) =="
./l1-contracts/bootstrap.sh all

echo "== 5/6  @oxide/l1-contracts ABI codegen (from foundry out/) =="
(cd yarn-project/l1-contracts && yarn generate)

echo "== 6/6  Build @oxide/scripts + its workspace deps =="
(cd yarn-project && yarn workspaces foreach -Rt --from '@oxide/scripts' run build)

echo
echo "Build complete. Artifacts ready for: oxide protocol deploy (portal-contracts … publish-version) and service image builds."
