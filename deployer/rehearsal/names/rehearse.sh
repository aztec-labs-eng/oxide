#!/usr/bin/env bash
# Rehearses the accounts and name-core Etherplan projects on Anvil against mock bridge contracts: a first deployment,
# a new bridge under the same IDs, a fee change that replaces and repoints the controller, a deposit-config change,
# a SIPA fee change that raises the SIPAFactory generation,
# and state that moved outside the deployer. It needs Foundry, the built deployer (corepack yarn deploy:build), and
# the name contract artifacts (build_l1_stealth_deposit_contracts, build_l1_name_registration_contracts,
# build_l1_resolver_contracts). It uses the local Etherplan workspace "rehearsal".
set -euo pipefail
S=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$S/../../.." && pwd)
W=rehearsal
cd "$ROOT"
rm -rf etherplan/accounts/.etherplan/$W etherplan/name-core/.etherplan/$W
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
port=8547
anvil --chain-id 31337 --port $port --silent &
anvil_pid=$!
trap 'kill $anvil_pid; rm -rf "$OUT"' EXIT
sleep 2
export ETH_RPC_URL=http://127.0.0.1:$port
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
token=$(deploy MockToken); registry=$(deploy MockRegistry); feed=$(deploy MockFeed); executor=$(deploy MockExecutor)
portalA=$(deploy MockPortal "$token" 7); portalB=$(deploy MockPortal "$token" 7)
fpcA=0x000000000000000000000000000000000000f0a1; fpcB=0x000000000000000000000000000000000000f0b2

say accounts: first deployment
node -e "import('$ROOT/deployer/dist/resolver/account_factory_pins.js').then(async m => console.log(JSON.stringify(await m.computeAccountFactoryPins(31337, 'oxide/rehearsal/acc-r1'))))" > "$OUT/pins.json"
cat > "$OUT/accounts.ethpvars" <<VARS
chainId = 31337
owner = "$A0"
domainOwner = "$A0"
accountFactoryCodeHash = "$(jq -r .accountFactoryCodeHash "$OUT/pins.json")"
accountImplementationCodeHash = "$(jq -r .accountImplementationCodeHash "$OUT/pins.json")"
VARS
avars=(--var-file "$OUT/accounts.ethpvars" --var mixer=oxide/rehearsal/acc-r1)
node deployer/dist/cli.js run_etherplan plan etherplan/accounts $W "${avars[@]}" > /dev/null
node deployer/dist/cli.js review_names_plan accounts etherplan/accounts/.etherplan/$W/plan.json "$OUT/pins.json" | jq -c .changes
node deployer/dist/cli.js run_etherplan apply etherplan/accounts $W "${avars[@]}" > /dev/null
node deployer/dist/cli.js run_etherplan plan etherplan/accounts $W "${avars[@]}" > /dev/null
node deployer/dist/cli.js verify_names_repeat_plan accounts etherplan/accounts/.etherplan/$W/plan.json
outputs() { (cd "etherplan/$1" && node "$ROOT/node_modules/etherplan/dist/cli.js" output --workspace $W | jq -r ".addresses[\"contract:$2\"]"); }
nameRegistry=$(outputs accounts nameRegistry); accountFactory=$(outputs accounts accountFactory)
echo "NameRegistry $nameRegistry"

generation=0
core_vars() { # portal fpcFunder registrationFee maxSubsidy [registrationDepositFee]
  local add=false; [[ $2 == "$fpcA" ]] || add=true
  cat > "$OUT/name-core.ethpvars" <<VARS
chainId = 31337
owner = "$A0"
nameRegistryAddress = "$nameRegistry"
nameRegistryCodeHash = "$(code "$nameRegistry")"
accountFactoryAddress = "$accountFactory"
accountFactoryCodeHash = "$(code "$accountFactory")"
underlyingAddress = "$token"
underlyingCodeHash = "$(code "$token")"
aztecRegistryAddress = "$registry"
aztecRegistryCodeHash = "$(code "$registry")"
portalAddress = "$1"
portalCodeHash = "$(code "$1")"
rollupVersion = "7"
depositFee = "250000"
registrationMin = "750000"
registrationFee = "$3"
registrationDepositFee = "${5:-250000}"
metadataUpdateFee = "500000"
sipaFactoryGeneration = $generation
initialBeneficiary = "$fpcA"
addBridgeBeneficiary = $add
$( [[ $add == true ]] && echo "bridgeBeneficiary = \"$2\"" )
depositSubsidyEnabled = true
depositPriceFeedAddress = "$feed"
depositPriceFeedCodeHash = "$(code "$feed")"
operationExecutorAddress = "$executor"
operationExecutorCodeHash = "$(code "$executor")"
depositTargetRelayerProfit = "1"
depositMaxSubsidyPerOperation = "$4"
depositMinCreditedAmount = "3"
VARS
}
record_calls() {
  local subsidy; subsidy=$(outputs name-core depositSubsidy)
  jq -n --arg controller "$(call "$nameRegistry" 'registrationController()(address)' | tr A-F a-f)" \
    --arg resolver "$(call "$nameRegistry" 'resolver()(address)' | tr A-F a-f)" \
    --argjson config "$(call "$subsidy" '$depositConfig()(uint128,uint128,uint128)' | awk '{print $1}' | jq -R . | jq -sc .)" \
    '{setRegistrationController: $controller, setResolver: $resolver, setDepositConfig: $config}' > "$OUT/calls.json"
}
record_factory() { # the factory generation and what the current receipt would record it blessed
  jq -n --argjson generation "$generation" --arg portal "$1" --arg deposit "$(outputs name-core depositSIPA)" \
    --arg registration "$(outputs name-core registrationSIPA)" --arg metadata "$(outputs name-core updateMetadataSIPA)" \
    '{generation: $generation, portal: $portal, blessed: {"call:blessDepositSIPA": $deposit,
      "call:blessRegistrationSIPA": $registration, "call:blessUpdateMetadataSIPA": $metadata}}' > "$OUT/factory.json"
}
apply_core() { # portal; mirrors deployer/bash/names/apply_names_release.sh
  local cvars=(--var-file "$OUT/name-core.ethpvars" --var mixer=oxide/rehearsal/nc-r1)
  local plan=etherplan/name-core/.etherplan/$W/plan.json status settled
  rm -f "$OUT/previous.ethpvars.json"; printf '\n' > "$OUT/previous.ethpvars"
  for _ in 1 2 3; do
    status=0
    node deployer/dist/cli.js run_etherplan plan etherplan/name-core $W "${cvars[@]}" --var-file "$OUT/previous.ethpvars" > /dev/null || status=$?
    [[ $status -le 1 ]] || return $status
    settled=$(cat "$OUT/previous.ethpvars")
    node deployer/dist/cli.js names_plan_inputs name-core $plan "$OUT/calls.json" "$OUT/previous.ethpvars" "$OUT/factory.json" | jq -c .
    [[ $(cat "$OUT/previous.ethpvars") != "$settled" ]] || break
  done
  node deployer/dist/cli.js run_etherplan plan etherplan/name-core $W "${cvars[@]}" --var-file "$OUT/previous.ethpvars" > /dev/null
  node deployer/dist/cli.js review_names_plan name-core $plan | jq -c '.changes | map("\(.action) \(.id)")'
  node deployer/dist/cli.js run_etherplan apply etherplan/name-core $W "${cvars[@]}" --var-file "$OUT/previous.ethpvars" > /dev/null
  generation=$(jq -r ".sipaFactoryGeneration // $generation" "$OUT/previous.ethpvars.json")
  node deployer/dist/cli.js run_etherplan plan etherplan/name-core $W "${cvars[@]}" --var "sipaFactoryGeneration=$generation" > /dev/null
  node deployer/dist/cli.js verify_names_repeat_plan name-core $plan
  record_calls
  record_factory "$1"
}
check() { [[ ${1,,} == "${2,,}" ]] && echo "ok: $3" || { echo "FAIL: $3 ($1 != $2)"; exit 1; }; }

say name-core: first deployment on bridge A
echo '{}' > "$OUT/calls.json"
echo '{"generation": 0, "portal": null, "blessed": {}}' > "$OUT/factory.json"
core_vars "$portalA" "$fpcA" 500000 100; apply_core "$portalA"
controller1=$(outputs name-core registrationController); resolver=$(outputs name-core resolver); factory=$(outputs name-core sipaFactory)
check "$(call "$nameRegistry" 'registrationController()(address)')" "$controller1" 'registry points at the controller'
check "$(call "$nameRegistry" 'resolver()(address)')" "$resolver" 'registry points at the Resolver'
registrationA=$(outputs name-core registrationSIPA)
check "$(call "$factory" 'implementationFor(address,uint8)(address)' "$portalA" 2)" "$registrationA" 'bridge A registration SIPA blessed'

say name-core: new bridge B, same IDs
core_vars "$portalB" "$fpcB" 500000 100; apply_core "$portalB"
check "$(outputs name-core registrationController)" "$controller1" 'controller kept'
check "$(outputs name-core resolver)" "$resolver" 'Resolver kept'
check "$(call "$factory" 'implementationFor(address,uint8)(address)' "$portalB" 2)" "$(outputs name-core registrationSIPA)" 'bridge B registration SIPA blessed'
check "$(call "$factory" 'implementationFor(address,uint8)(address)' "$portalA" 2)" "$registrationA" 'bridge A blessing stays'
check "$(call "$controller1" 'isBeneficiary(address)(bool)' "$fpcB")" true 'bridge B FPC funder added as beneficiary'
check "$(call "$(outputs name-core depositSubsidy)" 'PORTAL()(address)')" "$portalB" 'new deposit subsidy serves bridge B'

say name-core: registration fee change replaces and repoints the controller
core_vars "$portalB" "$fpcB" 600000 100; apply_core "$portalB"
controller2=$(outputs name-core registrationController)
[[ ${controller2,,} != "${controller1,,}" ]] && echo 'ok: controller replaced'
check "$(call "$nameRegistry" 'registrationController()(address)')" "$controller2" 'registry repointed to the new controller'
check "$(call "$controller2" 'isBeneficiary(address)(bool)' "$fpcB")" true 'new controller has the bridge B funder'

say name-core: deposit policy change on the same subsidy
core_vars "$portalB" "$fpcB" 600000 200; apply_core "$portalB"
check "$(call "$(outputs name-core depositSubsidy)" '$depositConfig()(uint128,uint128,uint128)' | sed -n 2p | awk '{print $1}')" 200 'deposit config updated in place'

say name-core: a registration SIPA fee change on the same bridge moves the SIPAFactory
oldFactory=$(outputs name-core sipaFactory); oldRegistrationController=$(outputs name-core registrationController)
oldResolver=$(outputs name-core resolver); oldDepositSubsidy=$(outputs name-core depositSubsidy); oldRegistration=$(outputs name-core registrationSIPA)
core_vars "$portalB" "$fpcB" 600000 200 300000; apply_core "$portalB"
check "$generation" 1 'SIPAFactory generation raised to 1'
newFactory=$(outputs name-core sipaFactory); newRegistration=$(outputs name-core registrationSIPA)
[[ ${newFactory,,} != "${oldFactory,,}" ]] && echo 'ok: SIPAFactory replaced' || { echo 'FAIL: factory kept'; exit 1; }
[[ ${newRegistration,,} != "${oldRegistration,,}" ]] && echo 'ok: registration SIPA replaced' || { echo 'FAIL: SIPA kept'; exit 1; }
check "$(call "$newFactory" 'implementationFor(address,uint8)(address)' "$portalB" 2)" "$newRegistration" 'new factory blesses the new registration SIPA'
check "$(call "$newFactory" 'implementationFor(address,uint8)(address)' "$portalB" 1)" "$(outputs name-core depositSIPA)" 'new factory blesses the deposit SIPA again'
check "$(call "$oldFactory" 'implementationFor(address,uint8)(address)' "$portalB" 2)" "$oldRegistration" 'old factory keeps its blessing'
for contract in registrationController resolver depositSubsidy; do
  [[ $(outputs name-core $contract | tr A-F a-f) != $(eval echo "\$old${contract^}" | tr A-F a-f) ]] \
    && echo "ok: $contract replaced" || { echo "FAIL: $contract kept"; exit 1; }
done
check "$(call "$nameRegistry" 'registrationController()(address)')" "$(outputs name-core registrationController)" 'registry repointed to the new controller'
check "$(call "$nameRegistry" 'resolver()(address)')" "$(outputs name-core resolver)" 'registry repointed to the new Resolver'
check "$(call "$(outputs name-core registrationController)" 'SIPA_FACTORY()(address)')" "$newFactory" 'new controller uses the new factory'

say name-core: a rerun keeps the raised generation
core_vars "$portalB" "$fpcB" 600000 200 300000; apply_core "$portalB"
check "$(outputs name-core sipaFactory)" "$newFactory" 'factory reused'
check "$generation" 1 'generation unchanged'

say name-core: a resolver change made outside the deployer stops the plan
cast send "$nameRegistry" 'updateResolver(address)' 0x000000000000000000000000000000000000dEaD --private-key $K0 --rpc-url "$ETH_RPC_URL" > /dev/null
core_vars "$portalB" "$fpcB" 650000 200
status=0
apply_core "$portalB" > "$OUT/drift.log" 2>&1 &
wait $! || status=$?
[[ $status -ne 0 ]] || { echo 'FAIL: drift was not detected'; exit 1; }
grep -o 'changed outside the deployer' "$OUT/drift.log" | head -1 && echo 'ok: drift detected'
say rehearsal passed
