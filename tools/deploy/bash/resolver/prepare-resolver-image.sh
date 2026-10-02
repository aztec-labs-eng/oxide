#!/usr/bin/env bash
# Run from any directory before building yarn-project/resolver-service/Dockerfile.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../../.." && pwd)"

cd "$root"
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
corepack yarn deploy build_resolver_l1_abis

cd "$root/yarn-project"
corepack yarn install --immutable

# Keep this set aligned with yarn-project/noir-contracts.js/scripts/generate-types.sh.
for contract in broadcaster_contract name_notification_test_contract oxide_token_contract passkey_test_account_contract; do
  (cd "$root/noir-projects/$contract" &&
    aztec compile --silence-warnings --inliner-aggressiveness 0 --package "$contract")
done
for circuit in frozen_deposit_refund frozen_notes_refund unprocessed_deposit_refund; do
  (cd "$root/noir-projects/$circuit" && aztec-nargo compile --silence-warnings --package "$circuit")
done

cd "$root/yarn-project"
corepack yarn workspace @oxide/noir-contracts.js generate
"$root/noir-projects/resolver_circuit/repin.sh" --check
