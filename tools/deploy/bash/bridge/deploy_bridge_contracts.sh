#!/usr/bin/env bash
set -euo pipefail

for name in WORKSPACE TARGET_ENVIRONMENT BRIDGE_ID CORE_VARS_FILE CORE_OUTPUT_DIR \
  CORE_RELEASE_BUCKET CORE_SEED_SHA256 CORE_ROLLUP_VERSION EXPECTED_L1_GENESIS_HASH \
  CORE_FPC_BENEFICIARY CORE_CLAIM_FPC_CLASS_ID CORE_CLAIM_FPC_SALT ETHERPLAN_DEPLOYERS ETHERPLAN_OWNER \
  ETHERPLAN_MAX_SPEND_WEI L2_DEPLOYMENT_SALT; do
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
[[ $CORE_SEED_SHA256 =~ ^[a-f0-9]{64}$ && $CORE_ROLLUP_VERSION =~ ^(0|[1-9][0-9]*)$ ]] || {
  echo 'Invalid core seed hash or rollup version' >&2
  exit 2
}
[[ -f "$CORE_OUTPUT_DIR/seed-ref.json" ]] || {
  echo 'Publish the bridge seed before deploying core contracts' >&2
  exit 2
}
jq -e --arg sha "$CORE_SEED_SHA256" '.sha256 == $sha' "$CORE_OUTPUT_DIR/seed-ref.json" >/dev/null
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
core_inputs="$CORE_OUTPUT_DIR/inputs.json"
[[ -f $core_inputs ]] || { echo "Missing prepared core inputs: $core_inputs" >&2; exit 2; }
L2_TOKEN_NAME=$(jq -er '.tokenName | strings' "$core_inputs")
L2_TOKEN_SYMBOL=$(jq -er '.tokenSymbol | strings' "$core_inputs")
L2_TOKEN_DECIMALS=$(jq -er '.tokenDecimals | numbers | tostring' "$core_inputs")
export L2_TOKEN_NAME L2_TOKEN_SYMBOL L2_TOKEN_DECIMALS
[[ $EXPECTED_L1_GENESIS_HASH =~ ^0x[[:xdigit:]]{64}$ ]] || { echo 'Invalid expected L1 genesis hash' >&2; exit 2; }
for name in CORE_FPC_BENEFICIARY CORE_CLAIM_FPC_CLASS_ID CORE_CLAIM_FPC_SALT; do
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

# Once the bridge has a core revision, the plan may redeploy only periphery contracts (check_core_plan), and a
# renounced Portal's owner check expects the zero owner.
corepack yarn deploy core_current "$CORE_RELEASE_BUCKET" "$BRIDGE_ID" "$CORE_OUTPUT_DIR"
core_var_args=(--var-file "$CORE_VARS_FILE")
if [[ -f $CORE_OUTPUT_DIR/current-core.json ]]; then
  CORE_CURRENT_PORTAL=$(jq -er .portal "$CORE_OUTPUT_DIR/current-core.json")
  export CORE_CURRENT_PORTAL
  current_owner=$(cast call "$CORE_CURRENT_PORTAL" 'owner()(address)' --rpc-url "$L1_RPC_URL")
  if [[ $current_owner =~ ^0x0{40}$ ]]; then
    core_var_args+=(--var portalOwnerRenounced=true)
  fi
fi

corepack yarn deploy deploy_bridge "$WORKSPACE" "${core_var_args[@]}" |
  tee "$CORE_OUTPUT_DIR/core-deployment.log"
core_result_file="$CORE_OUTPUT_DIR/deployment-result.json"
tail -n 1 "$CORE_OUTPUT_DIR/core-deployment.log" > "$core_result_file"
portal=$(jq -er .portal "$core_result_file")
token_class_id=$(jq -er .l2Deployment.classId "$core_result_file")

corepack yarn deploy publish_l2_token_artifact \
  dist/l2_contracts/artifacts/OxideToken.json "$CORE_RELEASE_BUCKET" "$token_class_id" \
  > "$CORE_OUTPUT_DIR/l2-artifact-ref.json"

# A fresh plan reads Etherplan's verified creation proof from remote state.
# Keep the deployment plan as evidence before replacing its local saved path.
cp "etherplan/core/.etherplan/$WORKSPACE/plan.json" "$CORE_OUTPUT_DIR/deployment-plan.json"
ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL} \
  corepack yarn deploy run_etherplan plan etherplan/core "$WORKSPACE" \
    --pipeline "${core_var_args[@]}" \
  > "$CORE_OUTPUT_DIR/post-apply-plan.log"
cp "etherplan/core/.etherplan/$WORKSPACE/plan.json" "$CORE_OUTPUT_DIR/verified-plan.json"

jq -e --arg portal "$portal" --arg genesis "$EXPECTED_L1_GENESIS_HASH" \
  --argjson chainId "$(jq -er .l1ChainId "$core_result_file")" '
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
' "$CORE_OUTPUT_DIR/verified-plan.json" > "$CORE_OUTPUT_DIR/portal-deployment.json"

jq -e --slurpfile result "$core_result_file" '
  def proof($id; $address):
    [.resources[] | select(.id == $id and .observation.status == "verified") | .observation.creationProof] |
    select(length == 1) | .[0] |
    select((.address | ascii_downcase) == ($address | ascii_downcase) and (.blockNumber | test("^[1-9][0-9]*$"))) |
    {blockNumber, transactionHash, blockHash, codeHash};
  $result[0] as $core |
  {plainWithdrawalExecutor: proof("contract:plainWithdrawalExecutor"; $core.plainWithdrawalExecutor),
   firstProverProofSubmitter: proof("contract:firstProverProofSubmitter"; $core.firstProverProofSubmitter),
   proverSubsidy: proof("contract:proverSubsidy"; $core.proverSubsidy),
   withdrawalSubsidy: (if $core.withdrawalSubsidy == null then null
     else proof("contract:withdrawalSubsidy"; $core.withdrawalSubsidy) end)}
' "$CORE_OUTPUT_DIR/verified-plan.json" > "$CORE_OUTPUT_DIR/periphery-deployment.json"

jq -e --arg bridgeId "$BRIDGE_ID" --arg environment "$TARGET_ENVIRONMENT" \
    --arg sourceCommit "$source_commit" \
    --arg rollupVersion "$CORE_ROLLUP_VERSION" --arg genesisHash "$EXPECTED_L1_GENESIS_HASH" \
    --arg beneficiary "$CORE_FPC_BENEFICIARY" \
    --arg classId "$CORE_CLAIM_FPC_CLASS_ID" --arg salt "$CORE_CLAIM_FPC_SALT" \
    --slurpfile portalDeployment "$CORE_OUTPUT_DIR/portal-deployment.json" \
    --slurpfile peripheryDeployment "$CORE_OUTPUT_DIR/periphery-deployment.json" \
    --slurpfile l2Artifact "$CORE_OUTPUT_DIR/l2-artifact-ref.json" \
    --slurpfile seed "$CORE_OUTPUT_DIR/seed-ref.json" \
  'select(.bridgeId == $bridgeId and .portal and .token and .proverSubsidy and has("withdrawalSubsidy") and has("withdrawalPriceFeed") and .plainWithdrawalExecutor and .firstProverProofSubmitter and .fpcFunder and
      .certManager and .nitroValidator and .frozenNotesRefundVerifier and .frozenDepositRefundVerifier and .unprocessedDepositRefundVerifier and
      .frozenNotesRefundVkSha256 and .frozenDepositRefundVkSha256 and .unprocessedDepositRefundVkSha256 and .initialization.action) |
    . + {stage: "core", environment: $environment,
      sourceCommit: $sourceCommit, seed: $seed[0],
      rollupVersion: $rollupVersion, l1GenesisHash: $genesisHash,
      portalDeployment: $portalDeployment[0], peripheryDeployment: $peripheryDeployment[0], l2Artifact: $l2Artifact[0],
      claimFpc: {beneficiary: $beneficiary, classId: $classId, salt: $salt}}' \
    "$core_result_file" \
    > "$CORE_OUTPUT_DIR/core.json"
corepack yarn deploy publish_core_receipt "$CORE_OUTPUT_DIR/core.json" \
  "$CORE_RELEASE_BUCKET" > "$CORE_OUTPUT_DIR/core-ref.json"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then {
  echo '### Core deployment'
  echo '```json'
  cat "$CORE_OUTPUT_DIR/core-ref.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"; fi
