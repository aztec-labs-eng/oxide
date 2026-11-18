#!/usr/bin/env bash
# Deploy one bridge on its bridge factory. The order follows the address dependencies: the PortalFactory predicts
# the Portal address, the L2 token address commits to that Portal, the Portal reads the token while it is
# constructed, and the periphery points at the Portal.
#   1. Predict the Portal address from the factory, the underlying token and the caps.
#   2. Publish the L2 token for that Portal and lock its class-update delay. When BRIDGE_CURRENT_RECORD names the
#      bridge's current revision, only verify the token that the revision recorded.
#   3. Deploy the Portal through the factory from the owner key, if it has no code yet.
#   4. Plan and apply the bridge's Etherplan project, which verifies the Portal and deploys the periphery.
#   5. Set the plain withdrawal subsidy's flow pricing from the owner key.
# The last stdout line is the bridge result JSON.
set -euo pipefail

usage() {
  echo 'usage: deploy_bridge [WORKSPACE] [--var name=value] [--var-file path.ethpvars]...' >&2
  exit 2
}

workspace=${ETHP_WORKSPACE:-local}
if [[ $# -gt 0 && $1 != --* ]]; then
  workspace=$1
  shift
fi
[[ $workspace =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || usage
if [[ -n ${BRIDGE_ID:-} ]]; then
  : "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required with BRIDGE_ID}"
  expected_workspace=$(bash "$(dirname "${BASH_SOURCE[0]}")/../etherplan/etherplan_workspace.sh" \
    "$TARGET_ENVIRONMENT" "$BRIDGE_ID")
  [[ $workspace == "$expected_workspace" ]] || {
    echo 'Bridge workspace does not match TARGET_ENVIRONMENT and BRIDGE_ID' >&2
    exit 2
  }
fi
variable_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --var)
      [[ $# -ge 2 ]] || usage
      variable_args+=("$1" "$2")
      shift 2
      ;;
    --var-file)
      [[ $# -ge 2 ]] || usage
      if [[ $2 = /* ]]; then
        variable_args+=(--var-file "$2")
      else
        variable_args+=(--var-file "$PWD/$2")
      fi
      shift 2
      ;;
    *) usage ;;
  esac
done

: "${L1_RPC_URL:?L1_RPC_URL is required}"
: "${AZTEC_NODE_URL:?AZTEC_NODE_URL is required}"
: "${BRIDGE_INPUTS:?BRIDGE_INPUTS is required: the prepare_bridge_inputs output}"
export ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL}
case ${AZTEC_LOCAL:-false} in
  true|1|false|0) required_status=checkpointed ;;
  *) echo 'AZTEC_LOCAL must be true or false' >&2; exit 2 ;;
esac

[[ -f $BRIDGE_INPUTS ]] || { echo "Missing prepared bridge inputs: $BRIDGE_INPUTS" >&2; exit 2; }
bridge_inputs=$(realpath "$BRIDGE_INPUTS")
if [[ -n ${BRIDGE_CURRENT_RECORD:-} ]]; then
  [[ -f $BRIDGE_CURRENT_RECORD ]] || { echo "Missing current bridge record: $BRIDGE_CURRENT_RECORD" >&2; exit 2; }
  BRIDGE_CURRENT_RECORD=$(realpath "$BRIDGE_CURRENT_RECORD")
  export BRIDGE_CURRENT_RECORD
fi
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
cd "$repo_root"
[[ -z $(git status --porcelain --untracked-files=all) ]] || {
  echo 'Bridge deployment requires a clean, committed source tree' >&2
  exit 2
}
for command in corepack cast jq; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 2; }
done
[[ -f node_modules/etherplan/dist/cli.js ]] || { echo 'Install root Yarn dependencies before deploying' >&2; exit 2; }

input() { jq -er --arg name "$1" '.[$name] | if type == "number" then tostring else strings end' "$bridge_inputs"; }
portal_factory=$(input portalFactory)

tee_registry=$(input teeRegistry)
portal=$(input portal)
underlying=$(input underlying)
rollup=$(input rollup)
tx_amount_cap=$(input txAmountCap)
rate=$(input rate)
global_limit=$(input globalLimit)
token_name=$(input tokenName)
token_symbol=$(input tokenSymbol)
token_decimals=$(input tokenDecimals)
[[ $portal_factory =~ ^0x[[:xdigit:]]{40}$ && $tee_registry =~ ^0x[[:xdigit:]]{40}$ &&
   $portal =~ ^0x[[:xdigit:]]{40}$ && $underlying =~ ^0x[[:xdigit:]]{40}$ && $rollup =~ ^0x[[:xdigit:]]{40}$ &&
   $tx_amount_cap =~ ^[1-9][0-9]*$ && $rate =~ ^(0|[1-9][0-9]*)$ &&
   $global_limit =~ ^(0|[1-9][0-9]*)$ && $token_decimals =~ ^[0-9]+$ ]] || {
  echo 'Prepared bridge inputs have an invalid address, block or cap' >&2
  exit 2
}

corepack yarn deploy:build
deploy_cli=(node "$repo_root/deployer/dist/cli.js")
if [[ ! -f l1-contracts/node_modules/@aztec-foundation/l1-artifacts/package.json ||
      ! -f l1-contracts/.deps/nitro-validator/src/NitroValidator.sol ||
      ! -f l1-contracts/.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol ]]; then
  "${deploy_cli[@]}" setup_l1_dependencies
fi
"${deploy_cli[@]}" build_bridge_l1_contracts
"${deploy_cli[@]}" build_l2_token

backend_args=()
backend=$(bash "$repo_root/deployer/bash/etherplan/etherplan_backend_config.sh" bridge "$workspace")
if [[ -n $backend ]]; then
  backend_args=(--backend "$backend")
  AWS_REGION=$(jq -er '.region' "$backend")
  export AWS_REGION
  # deploy_portal waits for the same confirmations as Etherplan.
  L1_CONFIRMATIONS=$(jq -er '.confirmations' "$backend")
  export L1_CONFIRMATIONS
fi

deployment_output_dir=$(mktemp -d)
trap 'rm -rf -- "$deployment_output_dir"' EXIT

# The plain withdrawal executor's constructor creates its withdrawal subsidy, so Etherplan pins both runtimes before
# it signs. The pins come from the artifacts built above and the prepared constructor inputs.
pins_file="$deployment_output_dir/withdrawal-executor-pins.json"
"${deploy_cli[@]}" withdrawal_executor_pins "$bridge_inputs" > "$pins_file"
pin() { jq -er --arg name "$1" '.[$name]' "$pins_file"; }
variable_args+=(--var "withdrawalExecutorCodeHash=$(pin executorCodeHash)"
  --var "withdrawalSubsidyCodeHash=$(pin subsidyCodeHash)")
# The stablecoin withdrawal subsidy pays the relays of each contract with the OperationExecutor code. The
# OperationExecutor has no immutables, so its built runtime is the code that each channel deploys.
operation_executor_runtime=$(jq -er '.deployedBytecode.object' \
  dist/l1_contracts/artifacts/OperationExecutor.sol/OperationExecutor.json)
variable_args+=(--var "operationExecutorCodeHash=$(cast keccak "$operation_executor_runtime")")

# 1. The Portal address does not depend on the L2 token, so the token can commit to it before the Portal exists.
caps="($tx_amount_cap,$rate,$global_limit)"
chain_id=$(cast chain-id --rpc-url "$L1_RPC_URL")
[[ $chain_id =~ ^[1-9][0-9]*$ ]] || { echo 'L1 RPC returned an invalid chain ID' >&2; exit 1; }

# 2. The token address commits to the Portal, the TeeRegistry, the seed's metadata and the transaction cap. A bridge
# with a revision keeps its token: deploy_l2_token reads it from BRIDGE_CURRENT_RECORD, fails before any L2
# transaction if the rebuilt token class or the inputs differ, and only verifies the token.
token_result_file="$deployment_output_dir/token.json"
AZTEC_EXPECTED_L1_CHAIN_ID="$chain_id" AZTEC_EXPECTED_ROLLUP_ADDRESS="$rollup" \
  L1_PORTAL_ADDRESS="$portal" TEE_REGISTRY_ADDRESS="$tee_registry" \
  L2_TOKEN_NAME="$token_name" L2_TOKEN_SYMBOL="$token_symbol" L2_TOKEN_DECIMALS="$token_decimals" \
  L2_TOKEN_MAX_NOTE_AMOUNT="$tx_amount_cap" \
  "${deploy_cli[@]}" deploy_l2_token > "$token_result_file"
token=$(jq -er '.address' "$token_result_file")
jq -e --arg portal "$portal" --arg teeRegistry "$tee_registry" --arg cap "$tx_amount_cap" \
  --arg status "$required_status" '
  .locked == true and .verifiedAt == $status and
  (.immutables.portal | ascii_downcase) == ($portal | ascii_downcase) and
  (.immutables.teeRegistry | ascii_downcase) == ($teeRegistry | ascii_downcase) and
  .immutables.maxNoteAmount == $cap
' "$token_result_file" >/dev/null && [[ $token =~ ^0x[[:xdigit:]]{64}$ ]] || {
  echo 'L2 token result is missing the address, the Portal binding, the lock, or the required status' >&2
  exit 1
}

# L2 deployment used predicted addresses. Confirm the published factory before any L1 send.
"${deploy_cli[@]}" await_bridge_factory "$bridge_inputs" "$BRIDGE_RELEASE_BUCKET"
portal_factory_block=$(input portalFactoryDeploymentBlock)
[[ $portal_factory_block =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid factory deployment block' >&2; exit 1; }
jq -e '.bridgeFactoryRef | {path, sha256}' "$bridge_inputs" > "$BRIDGE_OUTPUT_DIR/bridge-factory-ref.json"
predicted=$(cast call "$portal_factory" 'predictPortalAddress(address,(uint128,uint256,uint256))(address)' \
  "$underlying" "$caps" --rpc-url "$L1_RPC_URL")
[[ ${predicted,,} == "${portal,,}" ]] || { echo 'Published factory predicts another Portal' >&2; exit 1; }

# 3. Only the factory owner can deploy the Portal. A Portal that the factory did not create is never used: the
# PortalDeployed log of a factory transaction must name it, with this token and these caps.
portal_topic0=$(cast keccak 'PortalDeployed(address,address,bytes32,(uint128,uint256,uint256))')
pad_address() { printf '0x%064s' "${1#0x}" | tr ' ' 0 | tr '[:upper:]' '[:lower:]'; }
portal_topic=$(pad_address "$portal")
underlying_topic=$(pad_address "$underlying")
portal_log_data=$(cast abi-encode 'f(bytes32,(uint128,uint256,uint256))' "$token" "$caps" | tr '[:upper:]' '[:lower:]')

# Prints the deployment proof of the Portal from the receipt of factory transaction $1, or fails.
portal_deployment() {
  local receipt_file="$deployment_output_dir/portal-receipt.json"
  cast receipt "$1" --json --rpc-url "$L1_RPC_URL" > "$receipt_file"
  jq -ec --arg factory "${portal_factory,,}" --arg topic0 "${portal_topic0,,}" --arg portal "$portal_topic" \
    --arg underlying "$underlying_topic" --arg data "$portal_log_data" '
    select(.status == "0x1" or .status == 1 or .status == "1") |
    [.logs[] | select((.address | ascii_downcase) == $factory and (.topics[0] | ascii_downcase) == $topic0 and
      (.topics[1] | ascii_downcase) == $portal)] |
    select(length == 1) | .[0] |
    if (.topics[2] | ascii_downcase) != $underlying or (.data | ascii_downcase) != $data then
      error("the factory deployed this Portal with another L2 token or other caps; a new bridge needs other caps")
    else {transactionHash, blockHash, blockNumber} end
  ' "$receipt_file" || {
    echo "Transaction $1 did not deploy the Portal $portal through the PortalFactory" >&2
    return 1
  }
}

portal_tx=
if [[ $(cast code "$portal" --rpc-url "$L1_RPC_URL") == 0x ]]; then
  : "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required to deploy the Portal}"
  [[ -f $OWNER_KEYSTORE ]] || { echo "Owner keystore does not exist: $OWNER_KEYSTORE" >&2; exit 2; }
  deploy_receipt_file="$deployment_output_dir/deploy-portal.json"
  send_started=$SECONDS
  PORTAL_FACTORY_ADDRESS="$portal_factory" UNDERLYING_ADDRESS="$underlying" L2_TOKEN_ADDRESS="$token" \
    TX_AMOUNT_CAP="$tx_amount_cap" RATE="$rate" GLOBAL_LIMIT="$global_limit" \
    "${deploy_cli[@]}" with_key_lease bridge "$workspace" "$(input owner)" \
    node "$repo_root/deployer/dist/cli.js" deploy_portal > "$deploy_receipt_file"
  deploy_status=$(jq -er '.status' "$deploy_receipt_file")
  "${deploy_cli[@]}" record_receipt_waits script bridge "$workspace" "$deploy_receipt_file" "$((SECONDS - send_started))"
  [[ $deploy_status == 0x1 || $deploy_status == 1 ]] || {
    echo "Portal deployment failed with receipt status $deploy_status" >&2
    exit 1
  }
  portal_tx=$(jq -er '.transactionHash' "$deploy_receipt_file")
elif [[ ${BRIDGE_CURRENT_PORTAL_DEPLOYMENT_TX:-} =~ ^0x[[:xdigit:]]{64}$ ]]; then
  portal_tx=$BRIDGE_CURRENT_PORTAL_DEPLOYMENT_TX
else
  # An earlier run deployed the Portal but published no bridge revision. Its PortalDeployed log names the transaction.
  portal_tx=$(cast logs --json --from-block "$portal_factory_block" --to-block latest \
    --address "$portal_factory" "$portal_topic0" "$portal_topic" --rpc-url "$L1_RPC_URL" |
    jq -er 'select(length == 1) | .[0].transactionHash') || {
    echo "The Portal $portal has code, but the PortalFactory has no single PortalDeployed log for it" >&2
    exit 1
  }
fi
portal_proof=$(portal_deployment "$portal_tx")
portal_code_hash=$(cast codehash "$portal" --rpc-url "$L1_RPC_URL")
[[ $portal_code_hash =~ ^0x[[:xdigit:]]{64}$ && ! $portal_code_hash =~ ^0x(0{64}|c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470)$ ]] || {
  echo "The Portal $portal has no code" >&2
  exit 1
}
portal_block=$(jq -er '.blockNumber' <<<"$portal_proof")
# The receipt gives the block number in hex; Bash arithmetic reads the 0x prefix.
portal_block=$((portal_block))
portal_deployment_json=$(jq -cn --argjson proof "$portal_proof" --arg blockNumber "$portal_block" \
  --arg codeHash "$portal_code_hash" \
  '{blockNumber: $blockNumber, transactionHash: $proof.transactionHash, blockHash: $proof.blockHash,
    codeHash: $codeHash}')

# 4. The Portal exists, so Etherplan can verify it and deploy the periphery that points at it.
variable_args+=(--var "l2Token=$token" --var "portalCodeHash=$portal_code_hash")
plan_file="etherplan/bridge/.etherplan/$workspace/plan.json"
"${deploy_cli[@]}" run_etherplan plan etherplan/bridge "$workspace" --pipeline "${variable_args[@]}"
"${deploy_cli[@]}" check_withdrawal_executor_plan "$plan_file" "$pins_file"
# A bridge with a bridge revision keeps its Portal; only periphery contracts may deploy.
if [[ -n ${BRIDGE_CURRENT_PORTAL:-} ]]; then
  "${deploy_cli[@]}" check_bridge_plan "$plan_file" "$BRIDGE_CURRENT_PORTAL"
fi
if jq -e '.signers.owner != null' "$plan_file" >/dev/null; then
  : "${ETHERPLAN_OWNER:?ETHERPLAN_OWNER is required for subsidy policy calls}"
  (cd etherplan/bridge && node "$repo_root/node_modules/etherplan/dist/cli.js" schedule \
    --workspace "$workspace" --plan ".etherplan/$workspace/plan.json" \
    --deployers "$ETHERPLAN_DEPLOYERS" --owner "$ETHERPLAN_OWNER" "${variable_args[@]}")
fi
"${deploy_cli[@]}" run_etherplan apply etherplan/bridge "$workspace" --pipeline "${variable_args[@]}"
etherplan_output_file="$deployment_output_dir/etherplan.json"
(cd etherplan/bridge && node "$repo_root/node_modules/etherplan/dist/cli.js" output \
  --workspace "$workspace" "${backend_args[@]}") > "$etherplan_output_file"
etherplan_portal=$(jq -er '.addresses["external:oxidePortal"]' "$etherplan_output_file")
prover_subsidy=$(jq -er '.addresses["contract:proverSubsidy"]' "$etherplan_output_file")
plain_withdrawal_executor=$(jq -er '.addresses["contract:plainWithdrawalExecutor"]' "$etherplan_output_file")
stablecoin_withdrawal_executor=$(jq -er '.addresses["contract:stablecoinWithdrawalExecutor"]' "$etherplan_output_file")
stablecoin_withdrawal_subsidy=$(jq -er '.addresses["contract:stablecoinWithdrawalSubsidy"]' "$etherplan_output_file")
first_prover_proof_submitter=$(jq -er '.addresses["contract:firstProverProofSubmitter"]' "$etherplan_output_file")
fpc_funder=$(jq -er '.addresses["contract:fpcFunder"]' "$etherplan_output_file")
withdrawal_price_feed=$(jq -er '.addresses["external:withdrawalPriceFeed"]' "$etherplan_output_file")
etherplan_chain_id=$(jq -er '.chain.id' "$etherplan_output_file")
[[ ${etherplan_portal,,} == "${portal,,}" && $prover_subsidy =~ ^0x[[:xdigit:]]{40}$ &&
   $plain_withdrawal_executor =~ ^0x[[:xdigit:]]{40}$ && $stablecoin_withdrawal_executor =~ ^0x[[:xdigit:]]{40}$ &&
   $stablecoin_withdrawal_subsidy =~ ^0x[[:xdigit:]]{40}$ &&
   $first_prover_proof_submitter =~ ^0x[[:xdigit:]]{40}$ && $fpc_funder =~ ^0x[[:xdigit:]]{40}$ &&
   $withdrawal_price_feed =~ ^0x[[:xdigit:]]{40}$ && $etherplan_chain_id == "$chain_id" ]] || {
  echo 'Etherplan output has an invalid bridge address or chain ID' >&2
  exit 1
}

# 5. The owner sets the plain withdrawal subsidy's flow pricing here. Its subsidy is its
# SUBSIDY(). Etherplan verified its pinned runtime; it is not a resource of the project. It has a pricing for each
# flow. Etherplan configures the stablecoin subsidy's pricing in its owner lane.
withdrawal_subsidy=$(cast call "$plain_withdrawal_executor" 'SUBSIDY()(address)' --rpc-url "$L1_RPC_URL")
subsidy_owner=$(cast call "$withdrawal_subsidy" 'owner()(address)' --rpc-url "$L1_RPC_URL")
[[ ${plain_withdrawal_executor,,} == "$(pin executor | tr '[:upper:]' '[:lower:]')" &&
   ${withdrawal_subsidy,,} == "$(pin subsidy | tr '[:upper:]' '[:lower:]')" &&
   $(cast codehash "$withdrawal_subsidy" --rpc-url "$L1_RPC_URL") == "$(pin subsidyCodeHash)" &&
   ${subsidy_owner,,} == "$(input owner | tr '[:upper:]' '[:lower:]')" ]] || {
  echo "The withdrawal executor $plain_withdrawal_executor and its subsidy differ from the computed pins or owner" >&2
  exit 1
}
# set_subsidy_pricing LABEL SUBSIDY GETTER SETTER DESIRED [KEY]: when GETTER of KEY does not print DESIRED, the owner
# sends SETTER with KEY and DESIRED. DESIRED is the start price and the largest subsidy, one decimal per line.
set_subsidy_pricing() {
  local label=$1 subsidy=$2 getter=$3 setter=$4 desired=$5 key=("${@:6}") pricing status
  # cast appends a scientific form to a large number, so keep only the first word of each line.
  current_pricing() {
    cast call "$subsidy" "$getter" "${key[@]}" --rpc-url "$L1_RPC_URL" | cut -d' ' -f1
  }
  [[ $(current_pricing) == "$desired" ]] && return 0
  : "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required to set the withdrawal subsidy pricing}"
  [[ -f $OWNER_KEYSTORE ]] || { echo "Owner keystore does not exist: $OWNER_KEYSTORE" >&2; exit 2; }
  password_args=()
  if [[ -n ${OWNER_KEYSTORE_PASSWORD_FILE:-} ]]; then
    password_args=(--password-file "$OWNER_KEYSTORE_PASSWORD_FILE")
  fi
  pricing="($(head -n 1 <<<"$desired"),$(tail -n 1 <<<"$desired"))"
  local send_started=$SECONDS
  "${deploy_cli[@]}" with_key_lease bridge "$workspace" "$(input owner)" \
    cast send "$subsidy" "$setter" "${key[@]}" "$pricing" \
    --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" "${password_args[@]}" \
    --confirmations "${L1_CONFIRMATIONS:-1}" --json > "$deployment_output_dir/$label.json"
  status=$(jq -er '.status' "$deployment_output_dir/$label.json")
  "${deploy_cli[@]}" record_receipt_waits script bridge "$workspace" "$deployment_output_dir/$label.json" "$((SECONDS - send_started))"
  [[ $status == 0x1 || $status == 1 ]] || { echo "$label failed with status $status" >&2; exit 1; }
  [[ $(current_pricing) == "$desired" ]] || {
    echo "The withdrawal subsidy pricing of $label differs after $setter" >&2
    exit 1
  }
}
for flow in 0 1 2 3; do
  desired=$(jq -er --argjson flow "$flow" \
    '.withdrawalFlowPricing[$flow] | "\(.startPriceWei)\n\(.maxSubsidy)"' "$bridge_inputs")
  set_subsidy_pricing "plainWithdrawalExecutor-flow-pricing-$flow" "$withdrawal_subsidy" \
    '$flowPricing(uint8)(uint256,uint256)' 'setFlowPricing(uint8,(uint256,uint256))' "$desired" "$flow"
done

# The refund verifiers and their keys are the bridge factory's; the Etherplan checks read them from the Portal.
jq -c --arg workspace "$workspace" --arg bridgeId "${BRIDGE_ID:-}" --arg portal "$portal" --arg rollup "$rollup" \
  --arg token "$token" --arg txAmountCap "$tx_amount_cap" \
  --arg teeRegistry "$tee_registry" --arg portalFactory "$portal_factory" \
  --arg proverSubsidy "$prover_subsidy" --arg withdrawalSubsidy "$withdrawal_subsidy" \
  --arg withdrawalPriceFeed "$withdrawal_price_feed" \
  --arg plainWithdrawalExecutor "$plain_withdrawal_executor" --arg fpcFunder "$fpc_funder" \
  --arg stablecoinWithdrawalExecutor "$stablecoin_withdrawal_executor" \
  --arg stablecoinWithdrawalSubsidy "$stablecoin_withdrawal_subsidy" \
  --arg firstProverProofSubmitter "$first_prover_proof_submitter" \
  --argjson chainId "$chain_id" --slurpfile l2 "$token_result_file" \
  --argjson portalDeployment "$portal_deployment_json" '
  {workspace: $workspace, bridgeId: (if $bridgeId == "" then null else $bridgeId end), l1ChainId: $chainId,
    rollup: $rollup, portal: $portal, token: $token, txAmountCap: $txAmountCap,
    teeRegistry: $teeRegistry, portalFactory: $portalFactory, proverSubsidy: $proverSubsidy,
    withdrawalSubsidy: $withdrawalSubsidy, withdrawalPriceFeed: $withdrawalPriceFeed,
    plainWithdrawalExecutor: $plainWithdrawalExecutor, firstProverProofSubmitter: $firstProverProofSubmitter,
    stablecoinWithdrawalExecutor: $stablecoinWithdrawalExecutor, stablecoinWithdrawalSubsidy: $stablecoinWithdrawalSubsidy,
    fpcFunder: $fpcFunder,
    frozenNotesRefundVerifier, frozenDepositsRefundVerifier, unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256, frozenDepositsRefundVkSha256, unprocessedDepositRefundVkSha256,
    l2Deployment: $l2[0], portalDeployment: $portalDeployment}' "$bridge_inputs"
