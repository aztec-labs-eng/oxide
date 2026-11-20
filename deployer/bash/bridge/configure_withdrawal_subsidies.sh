#!/usr/bin/env bash
# Set withdrawal subsidy pricing after the deployment root applies.
set -euo pipefail

[[ $# -eq 4 ]] || {
  echo 'usage: configure_withdrawal_subsidies INPUTS_JSON PINS_JSON STABLECOIN_SUBSIDY OUTPUT_DIR' >&2
  exit 2
}
bridge_inputs=$1
pins_file=$2
stablecoin_withdrawal_subsidy=$3
deployment_output_dir=$4
: "${L1_RPC_URL:?L1_RPC_URL is required}"
[[ $stablecoin_withdrawal_subsidy =~ ^0x[[:xdigit:]]{40}$ ]] || exit 2
mkdir -p "$deployment_output_dir"
pin() { jq -er --arg name "$1" '.[$name]' "$pins_file"; }
input() { jq -er --arg name "$1" '.[$name]' "$bridge_inputs"; }
plain_withdrawal_executor=$(pin executor)
withdrawal_subsidy=$(cast call "$plain_withdrawal_executor" 'SUBSIDY()(address)' --rpc-url "$L1_RPC_URL")
subsidy_owner=$(cast call "$withdrawal_subsidy" 'owner()(address)' --rpc-url "$L1_RPC_URL")
[[ $(cast codehash "$plain_withdrawal_executor" --rpc-url "$L1_RPC_URL") == "$(pin executorCodeHash)" &&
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
  cast send "$subsidy" "$setter" "${key[@]}" "$pricing" \
    --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" "${password_args[@]}" \
    --confirmations "${L1_CONFIRMATIONS:-1}" --json > "$deployment_output_dir/$label.json"
  status=$(jq -er '.status' "$deployment_output_dir/$label.json")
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
desired=$(jq -er '.stablecoinWithdrawalPricing | "\(.startPriceWei)\n\(.maxSubsidy)"' "$bridge_inputs")
set_subsidy_pricing stablecoinWithdrawalSubsidy-pricing "$stablecoin_withdrawal_subsidy" \
  '$pricing()(uint256,uint256)' 'setPricing((uint256,uint256))' "$desired"
