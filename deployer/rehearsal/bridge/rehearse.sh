#!/usr/bin/env bash
# Rehearses the periphery of a bridge on Anvil against a mock Portal, as deploy_bridge runs it after the Portal
# exists: the pins, the plan and its checks, apply, and the repeat plan. Then the owner sets the subsidy values of the
# seed, a second run sends nothing, and a new value in the seed replaces the old one.
# It needs Foundry, the built deployer (corepack yarn deploy:build) and the bridge L1 artifacts in dist/l1_contracts
# (node deployer/dist/cli.js build_bridge_l1_contracts). It uses the local Etherplan workspace "rehearsal".
set -euo pipefail
S=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$S/../../.." && pwd)
W=rehearsal
P=etherplan/bridge
SET_VALUE=$ROOT/deployer/bash/bridge/set_subsidy_value.sh
cd "$ROOT"
rm -rf "$P/.etherplan/$W"
OUT=$ROOT/dist/bridge-rehearsal
rm -rf "$OUT"; mkdir -p "$OUT"
port=8550
anvil --chain-id 31337 --port $port --silent &
anvil_pid=$!
trap 'kill $anvil_pid; rm -rf "$OUT" "$S/mocks/out" "$S/mocks/cache" "$P/.etherplan/$W"; rmdir "$P/.etherplan" 2>/dev/null || true' EXIT
sleep 2
export ETH_RPC_URL=http://127.0.0.1:$port L1_RPC_URL=http://127.0.0.1:$port
K0=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
A0=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
K1=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
A1=0x70997970c51812dc3a010c7d01b50e0d17dc79c8
export ETHERPLAN_DEPLOYERS=$A1 ETHERPLAN_OWNER=$A0 ETHERPLAN_MAX_SPEND_WEI=100000000000000000000
export DEPLOYER_PRIVATE_KEY=$K1 OWNER_PRIVATE_KEY=$K0
deploy() {
  forge create --root "$S/mocks" "src/Mocks.sol:$1" --private-key $K0 --rpc-url "$ETH_RPC_URL" --broadcast --json \
    ${2:+--constructor-args "${@:2}"} 2>/dev/null | jq -r .deployedTo
}
code() { cast codehash "$1" --rpc-url "$ETH_RPC_URL"; }
call() { cast call "$1" "$2" "${@:3}" --rpc-url "$ETH_RPC_URL"; }
say() { printf '\n=== %s\n' "$*"; }
check() { [[ ${1,,} == "${2,,}" ]] && echo "ok: $3" || { echo "FAIL: $3 ($1 != $2)"; exit 1; }; }
cli() { node deployer/dist/cli.js "$@"; }
a() { printf '0x%040d' "$1"; }

rollupVersion=1
l2Token=0x$(printf '7%.0s' {1..64})
fpcBeneficiary=0x$(printf 'd%.0s' {1..64})
verifiers="[$(a 31),$(a 32),$(a 33)]"
token=$(deploy MockToken); feed=$(deploy MockFeed); teeRegistry=$(deploy MockTeeRegistry)
registry=$(deploy MockRegistry "$(deploy MockRollup "$token" "$(a 21)")")
portalFactory=$(deploy MockPortalFactory "$teeRegistry" "$registry" $rollupVersion "$verifiers")
portal=$(deploy MockPortal "[$token,$registry,$(a 11),$(a 12),$(a 13)]" $rollupVersion "$teeRegistry" "$verifiers" \
  "$l2Token" '[1000000000,1000000,1000000000000]')

# What prepare_bridge_inputs writes for the bridge seed.
cat > "$OUT/bridge.ethpvars" <<VARS
mixer = "oxide/rehearsal/brg-dai-r1"
chainId = 31337
registryAddress = "$registry"
registryCodeHash = "$(code "$registry")"
underlyingAddress = "$token"
underlyingCodeHash = "$(code "$token")"
owner = "$A0"
rollupVersion = "$rollupVersion"
rollup = "$(a 11)"
inbox = "$(a 12)"
outbox = "$(a 13)"
teeRegistryAddress = "$teeRegistry"
teeRegistryCodeHash = "$(code "$teeRegistry")"
portalFactoryAddress = "$portalFactory"
portalFactoryCodeHash = "$(code "$portalFactory")"
frozenNotesRefundVerifier = "$(a 31)"
frozenDepositsRefundVerifier = "$(a 32)"
unprocessedDepositRefundVerifier = "$(a 33)"
portal = "$portal"
txAmountCap = "1000000000"
rate = "1000000"
globalLimit = "1000000000000"
fpcBeneficiary = "$fpcBeneficiary"
withdrawalPriceFeedAddress = "$feed"
withdrawalPriceFeedCodeHash = "$(code "$feed")"
plainWithdrawalExecutorFee = "100000000000000000"
VARS
jq -n --arg portal "$portal" --arg owner "$A0" --arg feed "$feed" --arg token "$token" --arg registry "$registry" \
  --arg rollupVersion "$rollupVersion" --arg beneficiary "$fpcBeneficiary" \
  '{withdrawalExecutor: {mixer: "oxide/rehearsal/brg-dai-r1", portal: $portal, owner: $owner, priceFeed: $feed,
      asset: $token, assetDecimals: 18, fee: "100000000000000000"},
    fpcFunder: {chainId: 31337, registry: $registry, rollupVersion: $rollupVersion, l2Beneficiary: $beneficiary}}' \
  > "$OUT/inputs.json"
cli withdrawal_executor_pins "$OUT/inputs.json" > "$OUT/pins.json"
pin() { jq -er --arg executor "$1" --arg name "$2" '.[$executor][$name]' "$OUT/pins.json"; }
vars=(--var-file "$OUT/bridge.ethpvars" --var "l2Token=$l2Token" --var "portalCodeHash=$(code "$portal")"
  --var "withdrawalExecutorCodeHash=$(pin plainWithdrawalExecutor executorCodeHash)"
  --var "withdrawalSubsidyCodeHash=$(pin plainWithdrawalExecutor subsidyCodeHash)"
  --var "stablecoinWithdrawalExecutorCodeHash=$(pin stablecoinWithdrawalExecutor executorCodeHash)"
  --var "stablecoinWithdrawalSubsidyCodeHash=$(pin stablecoinWithdrawalExecutor subsidyCodeHash)")
plan=$P/.etherplan/$W/plan.json
# Prints the lines of an Etherplan log that are not the list of its variables.
report() { grep -v '^  ' "$1" | tail -n 8 >&2; }

say 'deploy the periphery as deploy_bridge does'
cli run_etherplan plan $P $W --pipeline "${vars[@]}" > "$OUT/plan.log" 2>&1 || { report "$OUT/plan.log"; exit 1; }
cli check_withdrawal_executor_plan "$plan" "$OUT/pins.json" > /dev/null
cli check_bridge_plan "$plan" "$portal" > /dev/null
jq -c '[.resources[] | select(.action != "reuse") | "\(.action) \(.id)"]' "$plan"
jq -e 'all(.resources[]; .id | startswith("call:") | not)' "$plan" > /dev/null && echo 'ok: the plan has no call'
cli run_etherplan apply $P $W --pipeline "${vars[@]}" > "$OUT/apply.log" 2>&1 || { report "$OUT/apply.log"; exit 1; }
echo 'ok: the first apply is complete'
(cd $P && node "$ROOT/node_modules/etherplan/dist/cli.js" output --workspace $W) > "$OUT/output.json" 2> /dev/null
proverSubsidy=$(jq -er '.addresses["contract:proverSubsidy"]' "$OUT/output.json")
executor=$(jq -er '.addresses["contract:stablecoinWithdrawalExecutor"]' "$OUT/output.json")
subsidy=$(call "$executor" 'SUBSIDY()(address)')
check "$(call "$proverSubsidy" 'owner()(address)')" "$A0" 'prover subsidy owner'
check "$(call "$proverSubsidy" 'PORTAL()(address)')" "$portal" 'prover subsidy Portal'
check "$subsidy" "$(pin stablecoinWithdrawalExecutor subsidy)" 'the stablecoin withdrawal subsidy is at its pin'

say 'the repeat plan of deploy_bridge_contracts reuses every resource'
cli run_etherplan plan $P $W --pipeline "${vars[@]}" > "$OUT/plan.log" 2>&1 || { report "$OUT/plan.log"; exit 1; }
jq -e 'all(.resources[]; .action == "reuse")' "$plan" > /dev/null && echo 'ok: every resource is reused'

# The Portal owner signs from a keystore, as in deploy_bridge.
mkdir "$OUT/keys"
printf 'rehearsal' > "$OUT/password"
cast wallet import owner --private-key $K0 --keystore-dir "$OUT/keys" --unsafe-password rehearsal > /dev/null
export OWNER_KEYSTORE=$OUT/keys/owner OWNER_KEYSTORE_PASSWORD_FILE=$OUT/password
claim() { bash "$SET_VALUE" "$OUT" proverSubsidy-claim "$proverSubsidy" '$subsidyPerProverClaim()(uint256)' 'setSubsidy(uint256)' "$1"; }
pricing() {
  bash "$SET_VALUE" "$OUT" stablecoinWithdrawalExecutor-pricing "$subsidy" '$pricing()(uint256,uint256)' \
    'setPricing((uint256,uint256))' "$(printf '%s\n%s' "$1" "$2")"
}
claim_of() { call "$proverSubsidy" '$subsidyPerProverClaim()(uint256)' | cut -d' ' -f1; }
pricing_of() { call "$subsidy" '$pricing()(uint256,uint256)' | cut -d' ' -f1 | paste -sd, -; }
nonce() { cast nonce $A0 --rpc-url "$ETH_RPC_URL"; }

say 'a seed with no subsidy for a prover claim sends nothing'
before=$(nonce)
claim 0
check "$(nonce)" "$before" 'no transaction'
check "$(claim_of)" 0 'prover claim subsidy'

say 'the subsidy values of the seed'
claim 50000000000000000
pricing 130000000 250000000000000000
check "$(claim_of)" 50000000000000000 'prover claim subsidy'
check "$(pricing_of)" 130000000,250000000000000000 'stablecoin withdrawal pricing'

say 'a second run sends nothing'
before=$(nonce)
claim 50000000000000000
pricing 130000000 250000000000000000
check "$(nonce)" "$before" 'no transaction'

say 'new values in the seed'
claim 0
pricing 200000000 500000000000000000
check "$(claim_of)" 0 'prover claim subsidy'
check "$(pricing_of)" 200000000,500000000000000000 'stablecoin withdrawal pricing'
say 'rehearsal passed'
