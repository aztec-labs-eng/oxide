#!/usr/bin/env bash
set -euo pipefail

for name in WORKSPACE TARGET_ENVIRONMENT BRIDGE_ID BRIDGE_VARS_FILE BRIDGE_OUTPUT_DIR \
  BRIDGE_RELEASE_BUCKET BRIDGE_SEED_SHA256 BRIDGE_ROLLUP_VERSION EXPECTED_L1_GENESIS_HASH \
  BRIDGE_FPC_BENEFICIARY BRIDGE_CLAIM_FPC_CLASS_ID BRIDGE_CLAIM_FPC_SALT ETHERPLAN_DEPLOYERS ETHERPLAN_OWNER \
  ETHERPLAN_MAX_SPEND_WEI L2_DEPLOYMENT_SALT; do
  [[ -n ${!name:-} ]] || { echo "Missing required environment variable: $name" >&2; exit 2; }
done
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
expected_workspace=$(bash "$repo_root/tools/deploy/bash/etherplan/etherplan_workspace.sh" "$TARGET_ENVIRONMENT" "$BRIDGE_ID")
[[ $WORKSPACE == "$expected_workspace" ]] || {
  echo 'Bridge workspace does not match TARGET_ENVIRONMENT and BRIDGE_ID' >&2
  exit 2
}
for name in L1_RPC_URL AZTEC_NODE_URL DEPLOYER_PRIVATE_KEY AZTEC_DEPLOYER_SECRET \
  OWNER_KEYSTORE_JSON OWNER_KEYSTORE_PASSWORD; do
  [[ -n ${!name:-} ]] || { echo "Missing required secret: $name" >&2; exit 2; }
done
[[ -z $(git -C "$repo_root" status --porcelain --untracked-files=all) ]] || {
  echo 'Bridge deployment requires a clean, committed source tree' >&2
  exit 2
}
source_commit=$(git -C "$repo_root" rev-parse HEAD)
[[ -z ${GITHUB_SHA:-} || $source_commit == "$GITHUB_SHA" ]] || {
  echo 'Bridge source commit differs from workflow commit' >&2
  exit 2
}
[[ $BRIDGE_SEED_SHA256 =~ ^[a-f0-9]{64}$ && $BRIDGE_ROLLUP_VERSION =~ ^(0|[1-9][0-9]*)$ ]] || {
  echo 'Invalid bridge seed hash or rollup version' >&2
  exit 2
}
[[ -f "$BRIDGE_OUTPUT_DIR/seed-ref.json" ]] || {
  echo 'Publish the bridge seed before deploying bridge contracts' >&2
  exit 2
}
jq -e --arg sha "$BRIDGE_SEED_SHA256" '.sha256 == $sha' "$BRIDGE_OUTPUT_DIR/seed-ref.json" >/dev/null
[[ $BRIDGE_OUTPUT_DIR == dist/bridge-deployment/* || $BRIDGE_OUTPUT_DIR == .context/* ]] || {
  echo 'BRIDGE_OUTPUT_DIR must be under dist/bridge-deployment or .context' >&2
  exit 2
}
git -C "$repo_root" check-ignore -q -- "$BRIDGE_OUTPUT_DIR/bridge.json" || {
  echo 'BRIDGE_OUTPUT_DIR must be gitignored' >&2
  exit 2
}
cd "$repo_root"
mkdir -p "$BRIDGE_OUTPUT_DIR"
[[ -f $BRIDGE_VARS_FILE ]] || { echo "Missing generated bridge variables file: $BRIDGE_VARS_FILE" >&2; exit 2; }
for command in aztec aztec-nargo aztec-bb aztec-forge cast jq; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 2; }
done
bridge_inputs="$BRIDGE_OUTPUT_DIR/inputs.json"
[[ -f $bridge_inputs ]] || { echo "Missing prepared bridge inputs: $bridge_inputs" >&2; exit 2; }
L2_TOKEN_NAME=$(jq -er '.tokenName | strings' "$bridge_inputs")
L2_TOKEN_SYMBOL=$(jq -er '.tokenSymbol | strings' "$bridge_inputs")
L2_TOKEN_DECIMALS=$(jq -er '.tokenDecimals | numbers | tostring' "$bridge_inputs")
export L2_TOKEN_NAME L2_TOKEN_SYMBOL L2_TOKEN_DECIMALS
[[ $EXPECTED_L1_GENESIS_HASH =~ ^0x[[:xdigit:]]{64}$ ]] || { echo 'Invalid expected L1 genesis hash' >&2; exit 2; }
for name in BRIDGE_FPC_BENEFICIARY BRIDGE_CLAIM_FPC_CLASS_ID BRIDGE_CLAIM_FPC_SALT; do
  [[ ${!name} =~ ^0x[[:xdigit:]]{64}$ ]] || { echo "Invalid $name" >&2; exit 2; }
done
actual_genesis_hash=$(cast block 0 --field hash --rpc-url "$L1_RPC_URL")
[[ ${actual_genesis_hash,,} == "${EXPECTED_L1_GENESIS_HASH,,}" ]] || {
  echo 'L1 RPC genesis block does not match the environment chain' >&2
  exit 2
}

umask 077
temp_dir=$(mktemp -d)
trap 'rm -r -- "$temp_dir"' EXIT
printf '%s' "$OWNER_KEYSTORE_JSON" > "$temp_dir/owner.json"
printf '%s' "$OWNER_KEYSTORE_PASSWORD" > "$temp_dir/owner-password"
export OWNER_KEYSTORE="$temp_dir/owner.json"
export OWNER_KEYSTORE_PASSWORD_FILE="$temp_dir/owner-password"
OWNER_PRIVATE_KEY=$(bash tools/deploy/bash/shared/decrypt_keystore.sh)
export OWNER_PRIVATE_KEY
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  printf '::add-mask::%s\n' "$OWNER_PRIVATE_KEY"
fi

# Once the bridge has a bridge revision, the plan may redeploy only periphery contracts (check_bridge_plan), and a
# renounced Portal's owner check expects the zero owner.
corepack yarn deploy bridge_current "$BRIDGE_RELEASE_BUCKET" "$BRIDGE_ID" "$BRIDGE_OUTPUT_DIR"
bridge_var_args=(--var-file "$BRIDGE_VARS_FILE")
if [[ -f $BRIDGE_OUTPUT_DIR/current-bridge.json ]]; then
  BRIDGE_CURRENT_PORTAL=$(jq -er .portal "$BRIDGE_OUTPUT_DIR/current-bridge.json")
  export BRIDGE_CURRENT_PORTAL
  current_owner=$(cast call "$BRIDGE_CURRENT_PORTAL" 'owner()(address)' --rpc-url "$L1_RPC_URL")
  if [[ $current_owner =~ ^0x0{40}$ ]]; then
    bridge_var_args+=(--var portalOwnerRenounced=true)
  fi
fi

corepack yarn deploy deploy_bridge "$WORKSPACE" "${bridge_var_args[@]}" |
  tee "$BRIDGE_OUTPUT_DIR/bridge-deployment.log"
bridge_result_file="$BRIDGE_OUTPUT_DIR/deployment-result.json"
tail -n 1 "$BRIDGE_OUTPUT_DIR/bridge-deployment.log" > "$bridge_result_file"
portal=$(jq -er .portal "$bridge_result_file")
token_class_id=$(jq -er .l2Deployment.classId "$bridge_result_file")

corepack yarn deploy publish_l2_token_artifact \
  dist/l2_token/artifacts/OxideToken.json "$BRIDGE_RELEASE_BUCKET" "$token_class_id" \
  > "$BRIDGE_OUTPUT_DIR/l2-artifact-ref.json"

# A fresh plan reads Etherplan's verified creation proof from remote state.
# Keep the deployment plan as evidence before replacing its local saved path.
cp "etherplan/bridge/.etherplan/$WORKSPACE/plan.json" "$BRIDGE_OUTPUT_DIR/deployment-plan.json"
ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL} \
  corepack yarn deploy run_etherplan plan etherplan/bridge "$WORKSPACE" \
    --pipeline "${bridge_var_args[@]}" \
  > "$BRIDGE_OUTPUT_DIR/post-apply-plan.log"
cp "etherplan/bridge/.etherplan/$WORKSPACE/plan.json" "$BRIDGE_OUTPUT_DIR/verified-plan.json"

jq -e --arg portal "$portal" --arg genesis "$EXPECTED_L1_GENESIS_HASH" \
  --argjson chainId "$(jq -er .l1ChainId "$bridge_result_file")" '
  select(all(.resources[]; .action == "reuse")) |
  [.resources[] | select(.id == "contract:oxidePortal" and .observation.status == "verified") |
    .observation.creationProof] |
  select(length == 1) | .[0] |
  select((.address | ascii_downcase) == ($portal | ascii_downcase) and
    .chain.id == $chainId and
    (.chain.genesisHash | ascii_downcase) == ($genesis | ascii_downcase) and
    (.blockNumber | test("^[1-9][0-9]*$")) and
    (.transactionHash | test("^0x[0-9a-fA-F]{64}$"))) |
  {blockNumber, transactionHash, blockHash, codeHash}
' "$BRIDGE_OUTPUT_DIR/verified-plan.json" > "$BRIDGE_OUTPUT_DIR/portal-deployment.json"

jq -e --slurpfile result "$bridge_result_file" '
  def proof($id; $address):
    [.resources[] | select(.id == $id and .observation.status == "verified") | .observation.creationProof] |
    select(length == 1) | .[0] |
    select((.address | ascii_downcase) == ($address | ascii_downcase) and (.blockNumber | test("^[1-9][0-9]*$"))) |
    {blockNumber, transactionHash, blockHash, codeHash};
  $result[0] as $bridge |
  {plainWithdrawalExecutor: proof("contract:plainWithdrawalExecutor"; $bridge.plainWithdrawalExecutor),
   firstProverProofSubmitter: proof("contract:firstProverProofSubmitter"; $bridge.firstProverProofSubmitter),
   proverSubsidy: proof("contract:proverSubsidy"; $bridge.proverSubsidy),
   withdrawalSubsidy: (if $bridge.withdrawalSubsidy == null then null
     else proof("contract:withdrawalSubsidy"; $bridge.withdrawalSubsidy) end)}
' "$BRIDGE_OUTPUT_DIR/verified-plan.json" > "$BRIDGE_OUTPUT_DIR/periphery-deployment.json"

jq -e --arg bridgeId "$BRIDGE_ID" --arg environment "$TARGET_ENVIRONMENT" \
    --arg sourceCommit "$source_commit" \
    --arg rollupVersion "$BRIDGE_ROLLUP_VERSION" --arg genesisHash "$EXPECTED_L1_GENESIS_HASH" \
    --arg beneficiary "$BRIDGE_FPC_BENEFICIARY" \
    --arg classId "$BRIDGE_CLAIM_FPC_CLASS_ID" --arg salt "$BRIDGE_CLAIM_FPC_SALT" \
    --slurpfile portalDeployment "$BRIDGE_OUTPUT_DIR/portal-deployment.json" \
    --slurpfile peripheryDeployment "$BRIDGE_OUTPUT_DIR/periphery-deployment.json" \
    --slurpfile l2Artifact "$BRIDGE_OUTPUT_DIR/l2-artifact-ref.json" \
    --slurpfile seed "$BRIDGE_OUTPUT_DIR/seed-ref.json" \
  'select(.bridgeId == $bridgeId and .portal and .token and .proverSubsidy and has("withdrawalSubsidy") and has("withdrawalPriceFeed") and .plainWithdrawalExecutor and .firstProverProofSubmitter and .fpcFunder and
      .certManager and .nitroValidator and .frozenNotesRefundVerifier and .frozenDepositRefundVerifier and .unprocessedDepositRefundVerifier and
      .frozenNotesRefundVkSha256 and .frozenDepositRefundVkSha256 and .unprocessedDepositRefundVkSha256 and .initialization.action) |
    . + {stage: "verified", environment: $environment,
      sourceCommit: $sourceCommit, seed: $seed[0],
      rollupVersion: $rollupVersion, l1GenesisHash: $genesisHash,
      portalDeployment: $portalDeployment[0], peripheryDeployment: $peripheryDeployment[0], l2Artifact: $l2Artifact[0],
      claimFpc: {beneficiary: $beneficiary, classId: $classId, salt: $salt}}' \
    "$bridge_result_file" \
    > "$BRIDGE_OUTPUT_DIR/bridge.json"
corepack yarn deploy publish_bridge_receipt "$BRIDGE_OUTPUT_DIR/bridge.json" \
  "$BRIDGE_RELEASE_BUCKET" > "$BRIDGE_OUTPUT_DIR/bridge-ref.json"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then {
  echo '### Bridge deployment'
  echo '```json'
  cat "$BRIDGE_OUTPUT_DIR/bridge-ref.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"; fi
