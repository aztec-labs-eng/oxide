#!/usr/bin/env bash
set -euo pipefail

for name in WORKSPACE TARGET_ENVIRONMENT BRIDGE_ID CORE_VARS_FILE CORE_OUTPUT_DIR \
  CORE_RELEASE_BUCKET CORE_TARGET_SHA256 CORE_ROLLUP_VERSION EXPECTED_L1_GENESIS_HASH \
  CORE_FPC_BENEFICIARY CORE_CLAIM_FPC_CLASS_ID CORE_CLAIM_FPC_SALT ETHERPLAN_DEPLOYERS ETHERPLAN_OWNER \
  ETHERPLAN_MAX_SPEND_WEI L2_TOKEN_NAME L2_TOKEN_SYMBOL L2_TOKEN_DECIMALS \
  L2_DEPLOYMENT_SALT AZTEC_LOCAL; do
  [[ -n ${!name:-} ]] || { echo "Missing required environment variable: $name" >&2; exit 2; }
done
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
expected_workspace=$(bash "$repo_root/tools/deploy/bash/etherplan/etherplan_workspace.sh" "$TARGET_ENVIRONMENT" "$BRIDGE_ID")
[[ $WORKSPACE == "$expected_workspace" ]] || {
  echo 'Core workspace does not match TARGET_ENVIRONMENT and BRIDGE_ID' >&2
  exit 2
}
for name in L1_RPC_URL AZTEC_NODE_URL DEPLOYER_PRIVATE_KEY AZTEC_DEPLOYER_SECRET \
  OWNER_KEYSTORE_JSON OWNER_KEYSTORE_PASSWORD; do
  [[ -n ${!name:-} ]] || { echo "Missing required secret: $name" >&2; exit 2; }
done
[[ -z $(git -C "$repo_root" status --porcelain --untracked-files=all) ]] || {
  echo 'Core deployment requires a clean, committed source tree' >&2
  exit 2
}
source_commit=$(git -C "$repo_root" rev-parse HEAD)
[[ -z ${GITHUB_SHA:-} || $source_commit == "$GITHUB_SHA" ]] || {
  echo 'Core source commit differs from workflow commit' >&2
  exit 2
}
[[ $CORE_TARGET_SHA256 =~ ^[a-f0-9]{64}$ && $CORE_ROLLUP_VERSION =~ ^(0|[1-9][0-9]*)$ ]] || {
  echo 'Invalid core target hash or rollup version' >&2
  exit 2
}
[[ $CORE_OUTPUT_DIR == dist/core-deployment/* || $CORE_OUTPUT_DIR == .context/* ]] || {
  echo 'CORE_OUTPUT_DIR must be under dist/core-deployment or .context' >&2
  exit 2
}
git -C "$repo_root" check-ignore -q -- "$CORE_OUTPUT_DIR/core.json" || {
  echo 'CORE_OUTPUT_DIR must be gitignored' >&2
  exit 2
}
cd "$repo_root"
mkdir -p "$CORE_OUTPUT_DIR"
[[ -f $CORE_VARS_FILE ]] || { echo "Missing generated core variables file: $CORE_VARS_FILE" >&2; exit 2; }
for command in aztec aztec-nargo aztec-bb aztec-forge cast jq; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 2; }
done
[[ $EXPECTED_L1_GENESIS_HASH =~ ^0x[[:xdigit:]]{64}$ ]] || { echo 'Invalid expected L1 genesis hash' >&2; exit 2; }
for name in CORE_FPC_BENEFICIARY CORE_CLAIM_FPC_CLASS_ID CORE_CLAIM_FPC_SALT; do
  [[ ${!name} =~ ^0x[[:xdigit:]]{64}$ ]] || { echo "Invalid $name" >&2; exit 2; }
done
actual_genesis_hash=$(cast block 0 --field hash --rpc-url "$L1_RPC_URL")
[[ ${actual_genesis_hash,,} == "${EXPECTED_L1_GENESIS_HASH,,}" ]] || {
  echo 'L1 RPC genesis block does not match the selected target' >&2
  exit 2
}

umask 077
temp_dir=$(mktemp -d)
trap 'rm -r -- "$temp_dir"' EXIT
printf '%s' "$OWNER_KEYSTORE_JSON" > "$temp_dir/owner.json"
printf '%s' "$OWNER_KEYSTORE_PASSWORD" > "$temp_dir/owner-password"
export OWNER_KEYSTORE="$temp_dir/owner.json"
export OWNER_KEYSTORE_PASSWORD_FILE="$temp_dir/owner-password"

npm run --silent deploy -- deploy_bridge "$WORKSPACE" \
  --var-file "$CORE_VARS_FILE" |
  tee "$CORE_OUTPUT_DIR/core-deployment.log"
tail -n 1 "$CORE_OUTPUT_DIR/core-deployment.log" |
  jq -e --arg bridgeId "$BRIDGE_ID" --arg environment "$TARGET_ENVIRONMENT" \
    --arg sourceCommit "$source_commit" --arg targetSha256 "$CORE_TARGET_SHA256" \
    --arg rollupVersion "$CORE_ROLLUP_VERSION" --arg genesisHash "$EXPECTED_L1_GENESIS_HASH" \
    --arg beneficiary "$CORE_FPC_BENEFICIARY" \
    --arg classId "$CORE_CLAIM_FPC_CLASS_ID" --arg salt "$CORE_CLAIM_FPC_SALT" \
    'select(.bridgeId == $bridgeId and .portal and .token and .proverSubsidy and has("withdrawalSubsidy") and has("withdrawalPriceFeed") and .initialization.action) |
    . + {schemaVersion: 1, stage: "core", environment: $environment,
      sourceCommit: $sourceCommit, targetSha256: $targetSha256,
      rollupVersion: $rollupVersion, l1GenesisHash: $genesisHash,
      claimFpc: {beneficiary: $beneficiary, classId: $classId, salt: $salt}}' \
    > "$CORE_OUTPUT_DIR/core.json"
npm run --silent deploy -- publish_core_receipt "$CORE_OUTPUT_DIR/core.json" \
  "$CORE_RELEASE_BUCKET" > "$CORE_OUTPUT_DIR/core-ref.json"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then {
  echo '### Core deployment'
  echo '```json'
  cat "$CORE_OUTPUT_DIR/core-ref.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"; fi
