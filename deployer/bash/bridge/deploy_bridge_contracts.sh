#!/usr/bin/env bash
set -euo pipefail

for name in WORKSPACE TARGET_ENVIRONMENT BRIDGE_ID BRIDGE_VARS_FILE BRIDGE_OUTPUT_DIR \
  BRIDGE_RELEASE_BUCKET BRIDGE_SEED_SHA256 BRIDGE_ROLLUP_VERSION EXPECTED_L1_GENESIS_HASH \
  BRIDGE_FPC_BENEFICIARY BRIDGE_CLAIM_FPC_CLASS_ID BRIDGE_CLAIM_FPC_SALT BRIDGE_CLAIM_FPC_PASSWORD_HASH \
  ETHERPLAN_DEPLOYERS ETHERPLAN_OWNER \
  ETHERPLAN_MAX_SPEND_WEI; do
  [[ -n ${!name:-} ]] || { echo "Missing required environment variable: $name" >&2; exit 2; }
done
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
expected_workspace=$(bash "$repo_root/deployer/bash/etherplan/etherplan_workspace.sh" "$TARGET_ENVIRONMENT" "$BRIDGE_ID")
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
for command in aztec aztec-nargo aztec-forge cast jq; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 2; }
done
bridge_inputs="$BRIDGE_OUTPUT_DIR/inputs.json"
[[ -f $bridge_inputs ]] || { echo "Missing prepared bridge inputs: $bridge_inputs" >&2; exit 2; }
export BRIDGE_INPUTS="$bridge_inputs"
jq -e '.bridgeFactoryRef | {path, sha256}' "$bridge_inputs" > "$BRIDGE_OUTPUT_DIR/bridge-factory-ref.json"
[[ $EXPECTED_L1_GENESIS_HASH =~ ^0x[[:xdigit:]]{64}$ ]] || { echo 'Invalid expected L1 genesis hash' >&2; exit 2; }
for name in BRIDGE_FPC_BENEFICIARY BRIDGE_CLAIM_FPC_CLASS_ID BRIDGE_CLAIM_FPC_SALT BRIDGE_CLAIM_FPC_PASSWORD_HASH; do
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
OWNER_PRIVATE_KEY=$(bash deployer/bash/shared/decrypt_keystore.sh)
export OWNER_PRIVATE_KEY
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  printf '::add-mask::%s\n' "$OWNER_PRIVATE_KEY"
fi

# Once the bridge has a bridge revision, the plan may redeploy only periphery contracts (check_bridge_plan), and the
# revision names the transaction that deployed its Portal.
corepack yarn deploy bridge_current "$BRIDGE_RELEASE_BUCKET" "$BRIDGE_ID" "$BRIDGE_OUTPUT_DIR"
bridge_var_args=(--var-file "$BRIDGE_VARS_FILE")
if [[ -f $BRIDGE_OUTPUT_DIR/current-bridge.json ]]; then
  BRIDGE_CURRENT_PORTAL=$(jq -er .portal "$BRIDGE_OUTPUT_DIR/current-bridge.json")
  BRIDGE_CURRENT_PORTAL_DEPLOYMENT_TX=$(jq -er .portalDeployment.transactionHash "$BRIDGE_OUTPUT_DIR/current-bridge.json")
  # deploy_l2_token takes the token from the revision and only verifies it.
  BRIDGE_CURRENT_RECORD=$(realpath "$BRIDGE_OUTPUT_DIR/current-bridge.json")
  export BRIDGE_CURRENT_PORTAL BRIDGE_CURRENT_PORTAL_DEPLOYMENT_TX BRIDGE_CURRENT_RECORD
fi

corepack yarn deploy deploy_bridge "$WORKSPACE" "${bridge_var_args[@]}" |
  tee "$BRIDGE_OUTPUT_DIR/bridge-deployment.log"
bridge_result_file="$BRIDGE_OUTPUT_DIR/deployment-result.json"
tail -n 1 "$BRIDGE_OUTPUT_DIR/bridge-deployment.log" > "$bridge_result_file"
token=$(jq -er .token "$bridge_result_file")
token_class_id=$(jq -er .l2Deployment.classId "$bridge_result_file")
portal_code_hash=$(jq -er .portalDeployment.codeHash "$bridge_result_file")

corepack yarn deploy publish_l2_token_artifact \
  dist/l2_token/artifacts/OxideToken.json "$BRIDGE_RELEASE_BUCKET" "$token_class_id" \
  > "$BRIDGE_OUTPUT_DIR/l2-artifact-ref.json"

# A fresh plan reads Etherplan's verified creation proofs of the periphery from remote state.
# Keep the deployment plan as evidence before replacing its local saved path.
cp "etherplan/bridge/.etherplan/$WORKSPACE/plan.json" "$BRIDGE_OUTPUT_DIR/deployment-plan.json"
# deploy_bridge built the artifacts, so the same inputs give the same withdrawal executor pins.
pins_file="$BRIDGE_OUTPUT_DIR/withdrawal-executor-pins.json"
corepack yarn deploy withdrawal_executor_pins "$bridge_inputs" > "$pins_file"
ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL} \
  corepack yarn deploy run_etherplan plan etherplan/bridge "$WORKSPACE" \
    --pipeline "${bridge_var_args[@]}" --var "l2Token=$token" --var "portalCodeHash=$portal_code_hash" \
    --var "withdrawalExecutorCodeHash=$(jq -er .plainWithdrawalExecutor.executorCodeHash "$pins_file")" \
    --var "withdrawalSubsidyCodeHash=$(jq -er .plainWithdrawalExecutor.subsidyCodeHash "$pins_file")" \
    --var "stablecoinWithdrawalExecutorCodeHash=$(jq -er .stablecoinWithdrawalExecutor.executorCodeHash "$pins_file")" \
    --var "stablecoinWithdrawalSubsidyCodeHash=$(jq -er .stablecoinWithdrawalExecutor.subsidyCodeHash "$pins_file")" \
  > "$BRIDGE_OUTPUT_DIR/post-apply-plan.log"
cp "etherplan/bridge/.etherplan/$WORKSPACE/plan.json" "$BRIDGE_OUTPUT_DIR/verified-plan.json"

# deploy_bridge proved the Portal deployment with the factory's PortalDeployed log; the fresh plan must reuse every
# resource, the Portal included.
jq -e '
  select(all(.resources[]; .action == "reuse") and any(.resources[]; .id == "external:oxidePortal"))
' "$BRIDGE_OUTPUT_DIR/verified-plan.json" >/dev/null || {
  echo 'The plan after apply does not reuse and verify every bridge resource' >&2
  exit 1
}
jq -e '.portalDeployment | select(.blockNumber | test("^[1-9][0-9]*$"))' "$bridge_result_file" \
  > "$BRIDGE_OUTPUT_DIR/portal-deployment.json"

# A withdrawal subsidy has no transaction of its own: its executor's creation transaction created it. Etherplan's
# pinned-runtime proof of each executor records the address and the runtime hash of its subsidy.
jq -e --slurpfile result "$bridge_result_file" '
  def created($id; $address):
    [.resources[] | select(.id == $id and .observation.status == "verified") | .observation.creationProof] |
    select(length == 1) | .[0] |
    select((.address | ascii_downcase) == ($address | ascii_downcase) and (.blockNumber | test("^[1-9][0-9]*$")));
  def proof($id; $address): created($id; $address) | {blockNumber, transactionHash, blockHash, codeHash};
  # The proofs of an executor and of the subsidy that it created, as [executor, subsidy].
  def executor($id; $address; $subsidyAddress):
    created($id; $address) as $executor |
    [$executor.createdCode[] | select(.getter == "SUBSIDY" and .createNonce == 1 and
      (.address | ascii_downcase) == ($subsidyAddress | ascii_downcase))] as $subsidy |
    select($executor.method == "pinned-runtime" and ($subsidy | length) == 1) |
    [($executor | {blockNumber, transactionHash, blockHash, codeHash}),
     ($executor | {blockNumber, transactionHash, blockHash, codeHash: $subsidy[0].codeHash})];
  $result[0] as $bridge |
  executor("contract:plainWithdrawalExecutor"; $bridge.plainWithdrawalExecutor; $bridge.withdrawalSubsidy) as $plain |
  executor("contract:stablecoinWithdrawalExecutor"; $bridge.stablecoinWithdrawalExecutor;
    $bridge.stablecoinWithdrawalSubsidy) as $stablecoin |
  {plainWithdrawalExecutor: $plain[0],
   firstProverProofSubmitter: proof("contract:firstProverProofSubmitter"; $bridge.firstProverProofSubmitter),
   proverSubsidy: proof("contract:proverSubsidy"; $bridge.proverSubsidy),
   withdrawalSubsidy: $plain[1],
   stablecoinWithdrawalExecutor: $stablecoin[0],
   stablecoinWithdrawalSubsidy: $stablecoin[1],
   fpcFunder: proof("contract:fpcFunder"; $bridge.fpcFunder)}
' "$BRIDGE_OUTPUT_DIR/verified-plan.json" > "$BRIDGE_OUTPUT_DIR/periphery-deployment.json"

jq -e --arg bridgeId "$BRIDGE_ID" --arg environment "$TARGET_ENVIRONMENT" \
    --arg sourceCommit "$source_commit" \
    --arg rollupVersion "$BRIDGE_ROLLUP_VERSION" --arg genesisHash "$EXPECTED_L1_GENESIS_HASH" \
    --arg beneficiary "$BRIDGE_FPC_BENEFICIARY" \
    --arg classId "$BRIDGE_CLAIM_FPC_CLASS_ID" --arg salt "$BRIDGE_CLAIM_FPC_SALT" \
    --arg passwordHash "$BRIDGE_CLAIM_FPC_PASSWORD_HASH" \
    --slurpfile peripheryDeployment "$BRIDGE_OUTPUT_DIR/periphery-deployment.json" \
    --slurpfile l2Artifact "$BRIDGE_OUTPUT_DIR/l2-artifact-ref.json" \
    --slurpfile seed "$BRIDGE_OUTPUT_DIR/seed-ref.json" \
  'select(.bridgeId == $bridgeId and .portal and .token and .txAmountCap and .teeRegistry and .portalFactory and .proverSubsidy and .withdrawalSubsidy and .withdrawalPriceFeed and .plainWithdrawalExecutor and .stablecoinWithdrawalExecutor and .stablecoinWithdrawalSubsidy and .firstProverProofSubmitter and .fpcFunder and
      .frozenNotesRefundVerifier and .frozenDepositsRefundVerifier and .unprocessedDepositRefundVerifier and
      .frozenNotesRefundVkSha256 and .frozenDepositsRefundVkSha256 and .unprocessedDepositRefundVkSha256 and
      .l2Deployment.locked == true and .portalDeployment) |
    . + {stage: "verified", environment: $environment,
      sourceCommit: $sourceCommit, seed: $seed[0],
      rollupVersion: $rollupVersion, l1GenesisHash: $genesisHash,
      peripheryDeployment: $peripheryDeployment[0], l2Artifact: $l2Artifact[0],
      claimFpc: {beneficiary: $beneficiary, classId: $classId, salt: $salt, passwordHash: $passwordHash}}' \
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
