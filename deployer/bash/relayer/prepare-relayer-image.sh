#!/usr/bin/env bash
# Run from any directory before building yarn-project/oxide-relayer/Dockerfile.
set -euo pipefail
repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"
[[ $# -eq 0 || ( $# -eq 1 && $1 == --dependencies-ready ) ]] || {
  echo 'usage: prepare-relayer-image.sh [--dependencies-ready]' >&2
  exit 2
}

cd "$repo_root"
if [[ ${1:-} != --dependencies-ready ]]; then
  YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deployer
  corepack yarn deploy:build
  corepack yarn deploy setup_l1_dependencies
fi
corepack yarn deploy generate_l1_abis

cd "$repo_root/yarn-project"
if [[ ${1:-} != --dependencies-ready ]]; then
  corepack yarn install --immutable
fi

# shellcheck source=deployer/bash/shared/noir_image_artifacts_cached.sh
source "$repo_root/deployer/bash/shared/noir_image_artifacts_cached.sh"
if noir_image_artifacts_cached "$repo_root"; then
  echo 'Using cached Noir contract and circuit artifacts'
else
  # Keep this set aligned with yarn-project/noir-contracts.js/scripts/generate-types.sh.
  for contract in broadcaster_contract name_notification_test_contract oxide_token_contract passkey_test_account_contract; do
    (cd "$repo_root/noir-projects/$contract" &&
      aztec compile --silence-warnings --inliner-aggressiveness 0 --package "$contract")
  done
  for circuit in frozen_deposits_refund frozen_notes_refund unprocessed_deposit_refund; do
    (cd "$repo_root/noir-projects/$circuit" && aztec-nargo compile --silence-warnings --package "$circuit")
  done
fi

cd "$repo_root/yarn-project"
corepack yarn workspace @oxide/noir-contracts.js generate
