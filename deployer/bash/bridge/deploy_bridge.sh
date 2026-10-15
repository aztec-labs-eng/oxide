#!/usr/bin/env bash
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
export ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL}
case ${AZTEC_LOCAL:-false} in
  true|1|false|0) required_status=checkpointed ;;
  *) echo 'AZTEC_LOCAL must be true or false' >&2; exit 2 ;;
esac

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

corepack yarn deploy:build
deploy_cli=(node "$repo_root/deployer/dist/cli.js")
if [[ ! -f l1-contracts/node_modules/@aztec/l1-artifacts/package.json ||
      ! -f l1-contracts/.deps/nitro-validator/src/NitroValidator.sol ||
      ! -f l1-contracts/.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol ]]; then
  "${deploy_cli[@]}" setup_l1_dependencies
fi
"${deploy_cli[@]}" build_refund_verifiers
"${deploy_cli[@]}" build_bridge_l1_contracts
"${deploy_cli[@]}" build_l2_token

"${deploy_cli[@]}" run_etherplan plan etherplan/bridge "$workspace" --pipeline "${variable_args[@]}"
# A bridge with a bridge revision keeps its Portal; only periphery contracts may deploy.
if [[ -n ${BRIDGE_CURRENT_PORTAL:-} ]]; then
  "${deploy_cli[@]}" check_bridge_plan "etherplan/bridge/.etherplan/$workspace/plan.json" "$BRIDGE_CURRENT_PORTAL"
fi
if jq -e '.signers.owner != null' "etherplan/bridge/.etherplan/$workspace/plan.json" >/dev/null; then
  : "${ETHERPLAN_OWNER:?ETHERPLAN_OWNER is required for subsidy policy calls}"
  (cd etherplan/bridge && node "$repo_root/node_modules/etherplan/dist/cli.js" schedule \
    --workspace "$workspace" --plan ".etherplan/$workspace/plan.json" \
    --deployers "$ETHERPLAN_DEPLOYERS" --owner "$ETHERPLAN_OWNER" "${variable_args[@]}")
fi
"${deploy_cli[@]}" run_etherplan apply etherplan/bridge "$workspace" --pipeline "${variable_args[@]}"
backend_args=()
backend=$(bash "$repo_root/deployer/bash/etherplan/etherplan_backend_config.sh" bridge "$workspace")
if [[ -n $backend ]]; then
  backend_args=(--backend "$backend")
  AWS_REGION=$(jq -er '.region' "$backend")
  export AWS_REGION
  L1_CONFIRMATIONS=$(jq -er '.confirmations' "$backend")
  export L1_CONFIRMATIONS
fi
deployment_output_dir=$(mktemp -d)
trap 'rm -rf -- "$deployment_output_dir"' EXIT
etherplan_output_file="$deployment_output_dir/etherplan.json"
(cd etherplan/bridge && node "$repo_root/node_modules/etherplan/dist/cli.js" output \
  --workspace "$workspace" "${backend_args[@]}") > "$etherplan_output_file"
portal=$(jq -er '.addresses["contract:oxidePortal"]' "$etherplan_output_file")
prover_subsidy=$(jq -er '.addresses["contract:proverSubsidy"]' "$etherplan_output_file")
plain_withdrawal_executor=$(jq -er '.addresses["contract:plainWithdrawalExecutor"]' "$etherplan_output_file")
first_prover_proof_submitter=$(jq -er '.addresses["contract:firstProverProofSubmitter"]' "$etherplan_output_file")
# Sky pins an existing funder; plain bridges deploy one here.
fpc_funder=$(jq -er '
  if .addresses["external:skyFpcFunder"] then
    if .addresses["contract:fpcFunder"] then error("both Sky and plain FPC funders are present")
    else .addresses["external:skyFpcFunder"] end
  else .addresses["contract:fpcFunder"] end
' "$etherplan_output_file")
withdrawal_subsidy=$(jq -r '.addresses["contract:withdrawalSubsidy"] // ""' "$etherplan_output_file")
# On mainnet the DAI funder can use this feed without a withdrawal subsidy.
withdrawal_price_feed=$(jq -r '.addresses["external:withdrawalPriceFeed"] // ""' "$etherplan_output_file")
# A seed can pin an existing CertManager and NitroValidator; otherwise the bridge deploys its own.
tee_contract() {
  jq -er --arg pinned "external:$1" --arg deployed "contract:$2" '
    if .addresses[$pinned] then
      if .addresses[$deployed] then error("both pinned and deployed \($deployed) are present")
      else .addresses[$pinned] end
    else .addresses[$deployed] end
  ' "$etherplan_output_file"
}
cert_manager=$(tee_contract teeCertManager certManager)
nitro_validator=$(tee_contract teeNitroValidator nitroValidator)
frozen_notes_verifier=$(jq -er '.addresses["contract:frozenNotesVerifier"]' "$etherplan_output_file")
frozen_deposit_verifier=$(jq -er '.addresses["contract:frozenDepositVerifier"]' "$etherplan_output_file")
unprocessed_deposit_verifier=$(jq -er '.addresses["contract:unprocessedDepositVerifier"]' "$etherplan_output_file")
chain_id=$(jq -er '.chain.id' "$etherplan_output_file")
[[ $portal =~ ^0x[[:xdigit:]]{40}$ && $prover_subsidy =~ ^0x[[:xdigit:]]{40}$ &&
   $plain_withdrawal_executor =~ ^0x[[:xdigit:]]{40}$ &&
   $first_prover_proof_submitter =~ ^0x[[:xdigit:]]{40}$ && $fpc_funder =~ ^0x[[:xdigit:]]{40}$ &&
   $cert_manager =~ ^0x[[:xdigit:]]{40}$ && $nitro_validator =~ ^0x[[:xdigit:]]{40}$ &&
   $frozen_notes_verifier =~ ^0x[[:xdigit:]]{40}$ && $frozen_deposit_verifier =~ ^0x[[:xdigit:]]{40}$ &&
   $unprocessed_deposit_verifier =~ ^0x[[:xdigit:]]{40}$ &&
   ( -z $withdrawal_subsidy || $withdrawal_subsidy =~ ^0x[[:xdigit:]]{40}$ ) &&
   ( -z $withdrawal_price_feed || $withdrawal_price_feed =~ ^0x[[:xdigit:]]{40}$ ) &&
   ( -z $withdrawal_subsidy || -n $withdrawal_price_feed ) &&
   $chain_id =~ ^[0-9]+$ ]] || {
  echo 'Etherplan output has an invalid bridge address or chain ID' >&2
  exit 1
}
# build_refund_verifiers wrote these keys above and matched their verifiers to the checked-in ones.
vk_sha256() { sha256sum "dist/refund_verifiers/keys/$1/vk" | cut -d' ' -f1; }
frozen_notes_vk=$(vk_sha256 frozen_notes_refund)
frozen_deposit_vk=$(vk_sha256 frozen_deposit_refund)
unprocessed_deposit_vk=$(vk_sha256 unprocessed_deposit_refund)
[[ $frozen_notes_vk =~ ^[0-9a-f]{64}$ && $frozen_deposit_vk =~ ^[0-9a-f]{64}$ &&
   $unprocessed_deposit_vk =~ ^[0-9a-f]{64}$ ]] || {
  echo 'Refund verifier keys are missing or unreadable' >&2
  exit 1
}

# Etherplan verified ROLLUP against the spec; this read pairs it with the Aztec node.
rollup=$(cast call "$portal" 'ROLLUP()(address)' --rpc-url "$L1_RPC_URL")
[[ $rollup =~ ^0x[[:xdigit:]]{40}$ ]] || { echo 'Portal returned an invalid Rollup address' >&2; exit 1; }

# Do not create an orphan token if a retry changes the salt or metadata after binding.
portal_initialized_before=$(cast call "$portal" "\$initialized()(bool)" --rpc-url "$L1_RPC_URL")
expected_token=
require_existing_token=false
case "$portal_initialized_before" in
  true)
    expected_token=$(cast call "$portal" "\$l2Portal()(bytes32)" --rpc-url "$L1_RPC_URL")
    [[ $expected_token =~ ^0x[[:xdigit:]]{64}$ ]] || {
      echo 'Initialized Portal returned an invalid L2 token address' >&2
      exit 1
    }
    require_existing_token=true
    ;;
  false)
    : "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required before deploying a token for an uninitialized Portal}"
    [[ -f $OWNER_KEYSTORE ]] || { echo "Owner keystore does not exist: $OWNER_KEYSTORE" >&2; exit 2; }
    ;;
  *) echo "Unexpected Portal initialized value: $portal_initialized_before" >&2; exit 1 ;;
esac

token_result_file="$deployment_output_dir/token.json"
AZTEC_EXPECTED_L1_CHAIN_ID="$chain_id" \
  AZTEC_EXPECTED_ROLLUP_ADDRESS="$rollup" AZTEC_EXPECTED_TOKEN_ADDRESS="$expected_token" \
  AZTEC_REQUIRE_EXISTING_TOKEN="$require_existing_token" L1_PORTAL_ADDRESS="$portal" \
  "${deploy_cli[@]}" deploy_l2_token > "$token_result_file"
token=$(jq -er '.address' "$token_result_file")
token_portal=$(jq -er '.portal' "$token_result_file")
verified_at=$(jq -er '.verifiedAt' "$token_result_file")
[[ $token =~ ^0x[[:xdigit:]]{64}$ && ${token_portal,,} == "${portal,,}" &&
   $verified_at == "$required_status" ]] || {
  echo 'L2 token result is missing the verified address, Portal binding, or required status' >&2
  exit 1
}

initialized=$(cast call "$portal" "\$initialized()(bool)" --rpc-url "$L1_RPC_URL")
init_action=reused
init_tx_hash=
case "$initialized" in
  true) ;;
  false)
    init_receipt_file="$deployment_output_dir/initialization.json"
    L1_PORTAL_ADDRESS="$portal" L2_TOKEN_ADDRESS="$token" \
      "${deploy_cli[@]}" initialize_portal > "$init_receipt_file"
    init_status=$(jq -er '.status' "$init_receipt_file")
    [[ $init_status == 0x1 || $init_status == 1 ]] || {
      echo "Portal initialization failed with receipt status $init_status" >&2
      exit 1
    }
    init_tx_hash=$(jq -er '.transactionHash' "$init_receipt_file")
    init_action=initialized
    ;;
  *) echo "Unexpected Portal initialized value: $initialized" >&2; exit 1 ;;
esac

initialized=$(cast call "$portal" "\$initialized()(bool)" --rpc-url "$L1_RPC_URL")
bound_token=$(cast call "$portal" "\$l2Portal()(bytes32)" --rpc-url "$L1_RPC_URL")
[[ $initialized == true && ${bound_token,,} == "${token,,}" ]] || {
  echo "Portal is not initialized against the verified L2 token: $bound_token" >&2
  exit 1
}

jq -cn --arg workspace "$workspace" --arg bridgeId "${BRIDGE_ID:-}" --arg portal "$portal" --arg rollup "$rollup" \
  --arg proverSubsidy "$prover_subsidy" --arg withdrawalSubsidy "$withdrawal_subsidy" \
  --arg withdrawalPriceFeed "$withdrawal_price_feed" \
  --arg plainWithdrawalExecutor "$plain_withdrawal_executor" --arg fpcFunder "$fpc_funder" \
  --arg firstProverProofSubmitter "$first_prover_proof_submitter" \
  --arg certManager "$cert_manager" --arg nitroValidator "$nitro_validator" \
  --arg frozenNotesVerifier "$frozen_notes_verifier" --arg frozenDepositVerifier "$frozen_deposit_verifier" \
  --arg unprocessedDepositVerifier "$unprocessed_deposit_verifier" \
  --arg frozenNotesVk "$frozen_notes_vk" --arg frozenDepositVk "$frozen_deposit_vk" \
  --arg unprocessedDepositVk "$unprocessed_deposit_vk" \
  --arg token "$token" --arg action "$init_action" --arg initTxHash "$init_tx_hash" \
  --argjson chainId "$chain_id" --slurpfile l2 "$token_result_file" \
  '{workspace: $workspace, bridgeId: (if $bridgeId == "" then null else $bridgeId end), l1ChainId: $chainId, rollup: $rollup, portal: $portal,
    token: $token, proverSubsidy: $proverSubsidy,
    withdrawalSubsidy: (if $withdrawalSubsidy == "" then null else $withdrawalSubsidy end),
    withdrawalPriceFeed: (if $withdrawalSubsidy == "" then null else $withdrawalPriceFeed end),
    plainWithdrawalExecutor: $plainWithdrawalExecutor, firstProverProofSubmitter: $firstProverProofSubmitter,
    fpcFunder: $fpcFunder,
    certManager: $certManager, nitroValidator: $nitroValidator,
    frozenNotesRefundVerifier: $frozenNotesVerifier, frozenDepositRefundVerifier: $frozenDepositVerifier,
    unprocessedDepositRefundVerifier: $unprocessedDepositVerifier,
    frozenNotesRefundVkSha256: $frozenNotesVk, frozenDepositRefundVkSha256: $frozenDepositVk,
    unprocessedDepositRefundVkSha256: $unprocessedDepositVk,
    l2Deployment: $l2[0], initialization: {
      action: $action, txHash: (if $initTxHash == "" then null else $initTxHash end)
    }}'
