#!/usr/bin/env bash
#
# Build every artifact a per-version deploy consumes, in dependency order. Run
# identically from a laptop and from the GitHub Action — CI adds only a clean
# toolchain (foundry + aztec + node/yarn + docker), never a different recipe, so
# a green build here is real evidence the Action's build will pass.
#
# Order is load-bearing:
#   1. Submodules — TEEPortal imports ICertManager from lib/nitro-validator; the
#      forge test fixtures import the shared contracts from lib/oxide-infra.
#   2. yarn install — noir-projects + the codegen below call bb / aztec / builder
#      from yarn-project/node_modules/.bin.
#   3. noir-projects — compile the asserted-token contract + both escape-door
#      circuits, writing each circuit's vk.
#   4. l1-contracts — `bb write_solidity_verifier` regenerates the two escape-door
#      Solidity verifiers FROM those vks, then `forge build`. DeployPortal.s.sol
#      imports the generated verifiers, so codegen must precede the forge build.
#   5. @oxide/l1-contracts ABI codegen (gen_abis) — reads foundry out/, so it runs
#      after the forge build.
#   6. @oxide/scripts (+ its workspace deps) — the TS the L2 / register / smoke
#      steps run.
#
# Idempotent: every delegated bootstrap short-circuits warm runs, so re-running
# only rebuilds what changed.
#
# Usage: deploy/build.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

echo "== 1/6  Submodules =="
if [ ! -f l1-contracts/lib/nitro-validator/foundry.toml ]; then
  git submodule update --init --recursive l1-contracts/lib/nitro-validator
fi
# The forge test suite imports the shared L1 contracts from the oxide-infra
# submodule (@shared-l1 remap); `forge build` compiles test/, so it must be present.
if [ ! -d l1-contracts/lib/oxide-infra/shared-l1 ]; then
  git submodule update --init --recursive l1-contracts/lib/oxide-infra
fi

echo "== 2/6  yarn install (bb + aztec + builder for codegen) =="
(cd yarn-project && corepack enable && yarn install)

echo "== 3/6  noir-projects (asserted-token contract + escape-door circuits + vks) =="
./noir-projects/bootstrap.sh

echo "== 4/6  l1-contracts (verifier codegen from vks, then forge build) =="
./l1-contracts/bootstrap.sh all

echo "== 5/6  @oxide/l1-contracts ABI codegen (from foundry out/) =="
(cd yarn-project/l1-contracts && yarn generate)

echo "== 6/6  Build @oxide/scripts + its workspace deps =="
(cd yarn-project && yarn workspaces foreach -Rt --from '@oxide/scripts' run build)

echo
echo "Build complete. Artifacts ready for: deploy/deploy (01-l1 … 06-smoke)."
