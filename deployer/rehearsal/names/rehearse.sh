#!/usr/bin/env bash
# Rehearses the accounts, name-core and forwarding-table Etherplan projects on Anvil against mock bridge contracts:
# a first deployment with one token, a second token on the same table, a refused new bridge for a listed token, a
# deposit-config and a beneficiary change, a factory that joins the controller whitelist while the controller stays, a
# registration fee change that replaces and repoints the controller with the whitelist, a dropped factory, a new SIPA
# factory for a listed token, and state that moved outside the deployer. It needs Foundry, the built deployer
# (corepack yarn deploy:build), and the name contract artifacts (build_l1_stealth_deposit_contracts,
# build_l1_name_registration_contracts, build_l1_resolver_contracts). It uses the local Etherplan workspace
# "rehearsal".
set -euo pipefail
S=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$S/../../.." && pwd)
W=rehearsal
cd "$ROOT"
rm -rf etherplan/accounts/.etherplan/$W etherplan/name-core/.etherplan/$W etherplan/forwarding-table/.etherplan/$W
OUT=$(mktemp -d)
trap 'rm -rf "$OUT" etherplan/name-core/rows.ethp etherplan/name-core/registration.ethp' EXIT
port=8547
anvil --chain-id 31337 --port $port --silent &
anvil_pid=$!
trap 'kill $anvil_pid; rm -rf "$OUT" etherplan/name-core/rows.ethp etherplan/name-core/registration.ethp' EXIT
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
dai=$(deploy MockToken); susds=$(deploy MockToken); registry=$(deploy MockRegistry); feed=$(deploy MockFeed)
executor=$(deploy MockExecutor)
portalDai1=$(deploy MockPortal "$dai" 7); portalDai2=$(deploy MockPortal "$dai" 7); portalSusds=$(deploy MockPortal "$susds" 7)
usdc=$(deploy MockToken); portalUsdc=$(deploy MockPortal "$usdc" 7)
usdt=$(deploy MockToken); portalUsdt=$(deploy MockPortal "$usdt" 7)
fpcDai1=0x000000000000000000000000000000000000f0a1; fpcDai2=0x000000000000000000000000000000000000f0a2
# A registration factory that a previous revision recorded on the whitelist, which a later run drops.
earlierFactory=0x000000000000000000000000000000000000fac1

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

check() { [[ ${1,,} == "${2,,}" ]] && echo "ok: $3" || { echo "FAIL: $3 ($1 != $2)"; exit 1; }; }
apply_project() { # project mixer vars calls; mirrors deployer/bash/names/apply_names_release.sh
  local project=$1 mixer=$2 vars=$3 calls=$4
  local pvars=(--var-file "$vars" --var "mixer=$mixer")
  local plan=etherplan/$project/.etherplan/$W/plan.json status settled
  rm -f "$OUT/previous.ethpvars.json"; printf '\n' > "$OUT/previous.ethpvars"
  for _ in 1 2 3; do
    status=0
    node deployer/dist/cli.js run_etherplan plan etherplan/$project $W "${pvars[@]}" --var-file "$OUT/previous.ethpvars" > /dev/null || status=$?
    [[ $status -le 1 ]] || return $status
    settled=$(cat "$OUT/previous.ethpvars")
    node deployer/dist/cli.js names_plan_inputs $project $plan "$calls" "$OUT/previous.ethpvars" | jq -c .
    [[ $(cat "$OUT/previous.ethpvars") != "$settled" ]] || break
  done
  node deployer/dist/cli.js run_etherplan plan etherplan/$project $W "${pvars[@]}" --var-file "$OUT/previous.ethpvars" > /dev/null
  node deployer/dist/cli.js review_names_plan $project $plan | jq -c '.changes | map("\(.action) \(.id)")'
  # A rerun continues an unfinished saved plan with the inputs that the plan holds; they must give the same spec.
  local spec; spec=$(jq -r .specHash $plan)
  node deployer/dist/cli.js names_resumed_plan_inputs $project $plan "$OUT/resumed.ethpvars" > /dev/null
  node deployer/dist/cli.js run_etherplan plan etherplan/$project $W "${pvars[@]}" --var-file "$OUT/resumed.ethpvars" > /dev/null
  check "$(jq -r .specHash $plan)" "$spec" "$project: the saved plan holds the inputs of its spec"
  node deployer/dist/cli.js run_etherplan apply etherplan/$project $W "${pvars[@]}" --var-file "$OUT/previous.ethpvars" > /dev/null
  node deployer/dist/cli.js run_etherplan plan etherplan/$project $W "${pvars[@]}" > /dev/null
  node deployer/dist/cli.js verify_names_repeat_plan $project $plan
}

core_mixer=oxide/rehearsal/nc-r1
sipa_pins() { # the SIPA factory pins and the NamePortal address that prepare_name_core computes
  node --input-type=module -e "
    import { computeSipaFactoryPins, predictNamePortal } from '$ROOT/deployer/dist/names/sipa_factories.js';
    const namePortal = predictNamePortal('$core_mixer', '$nameRegistry', '$registry', '$accountFactory');
    const pins = await computeSipaFactoryPins(31337, '$core_mixer', {
      nameRegistry: '$nameRegistry', accountFactory: '$accountFactory', namePortal });
    console.log(JSON.stringify({ namePortal, pins }));
  " > "$OUT/sipa-pins.json"
}
pin() { jq -r ".pins.$1.$2" "$OUT/sipa-pins.json"; }

table_vars() { # beneficiary
  cat > "$OUT/forwarding-table.ethpvars" <<VARS
chainId = 31337
owner = "$A0"
rollupVersion = "7"
initialBeneficiary = "$A0"
beneficiary = "$1"
VARS
}
fees='{"deposit":{"sweepTip":"250000","beneficiaryFee":"0"},"registration":{"sweepTip":"500000","beneficiaryFee":"0"}}'
by_factory() { # fees by SIPA type -> fees by name-core's factory of each type
  jq -c --slurpfile pins "$OUT/sipa-pins.json" 'with_entries(.key = $pins[0].pins[.key].factory)' <<< "$1"
}
write_rows() { # recorded.json key=token:portal... ; the code that set_forwarding_rows runs
  local recorded=$1; shift
  node --input-type=module -e "
    import { readFileSync } from 'node:fs';
    import { createPublicClient, createWalletClient, http } from 'viem';
    import { privateKeyToAccount } from 'viem/accounts';
    import { foundry } from 'viem/chains';
    import { writeRows } from '$ROOT/deployer/dist/forwarding_table/forwarding_table.js';
    const recorded = JSON.parse(readFileSync(process.argv[1], 'utf8'));
    const factories = JSON.parse(process.argv[2]);
    const transport = http('$ETH_RPC_URL');
    const client = createPublicClient({ chain: foundry, transport });
    const wallet = createWalletClient({ account: privateKeyToAccount('$K0'), chain: foundry, transport });
    const rows = process.argv.slice(3).map(arg => {
      const [key, rest] = arg.split('=');
      const [token, portal] = rest.split(':');
      return { key, token, target: { portal: portal.toLowerCase(), factories }, recorded: recorded[key] };
    });
    console.log(JSON.stringify(await writeRows(client, wallet, '$(outputs forwarding-table forwardingTable)', rows)));
  " "$recorded" "$(by_factory "${row_fees:-$fees}")" "$@"
}
record_rows() { # key=token:portal...
  local rows='{}' factories
  factories=$(by_factory "$fees")
  for arg in "$@"; do
    key=${arg%%=*}; portal=${arg##*:}
    rows=$(jq -c --arg key "$key" --arg portal "${portal,,}" --argjson factories "$factories" '. + {($key): {portal: $portal, factories: $factories}}' <<< "$rows")
  done
  echo "$rows" > "$OUT/rows.json"
}
approve_table() { # what set_forwarding_rows runs after the rows: the Resolver predicts deposit addresses on the table
  local resolver table
  resolver=$(outputs name-core resolver); table=$(outputs forwarding-table forwardingTable)
  [[ $(call "$resolver" 'approvedTable(address)(bool)' "$table") == true ]] ||
    cast send "$resolver" 'approveTable(address)' "$table" --private-key $K0 --rpc-url "$ETH_RPC_URL" > /dev/null
}
apply_table() { # beneficiary key=token:portal...
  table_vars "$1"; shift
  apply_project forwarding-table oxide/rehearsal/ftb-r1 "$OUT/forwarding-table.ethpvars" "$OUT/table-calls.json"
  write_rows "$OUT/rows.json" "$@"
  record_rows "$@"
  approve_table
  jq -n --arg beneficiary "$(call "$(outputs forwarding-table forwardingTable)" '$beneficiary()(address)' | tr A-F a-f)" \
    '{setBeneficiary: $beneficiary}' > "$OUT/table-calls.json"
}
row_portal() { call "$table" '$rows(address)(address)' "$1"; }
row_tip() { call "$table" 'rowFor(address,address)(address,address,uint128,uint128)' "$1" "$2" | sed -n 4p | awk '{print $1}'; }

registration_ethp() { # the whitelist calls and the repoint that prepare_name_core writes, from the previous whitelist
  node --input-type=module -e "
    import { readFileSync, writeFileSync } from 'node:fs';
    import { planRegistrationFactories, registrationResources } from '$ROOT/deployer/dist/names/name_core.js';
    const plan = planRegistrationFactories({
      previous: JSON.parse(readFileSync('$OUT/registration-recorded.json', 'utf8')).registrationFactories,
      registrationFactory: '$(pin registration factory)',
      droppedFactories: JSON.parse('${dropped:-[]}'),
    });
    writeFileSync('$OUT/registration.json', JSON.stringify(plan));
    process.stdout.write(registrationResources(plan));
  " > etherplan/name-core/registration.ethp
}
allowed() { call "$1" 'isRegistrationFactory(address)(bool)' "$2"; }
record_registration() { # what publish_name_core checks and records for the next run
  local controller factory
  controller=$(outputs name-core registrationController)
  for factory in $(jq -r '.whitelist[]' "$OUT/registration.json"); do
    check "$(allowed "$controller" "$factory")" true "the controller allows $factory"
  done
  for factory in $(jq -r '.dropped[]' "$OUT/registration.json"); do
    check "$(allowed "$controller" "$factory")" false "the controller does not allow $factory"
  done
  jq '{registrationFactories: .whitelist}' "$OUT/registration.json" > "$OUT/registration-recorded.json"
}

core_vars() { # registrationFee feeTokenFunder
  cat > "$OUT/name-core.ethpvars" <<VARS
chainId = 31337
owner = "$A0"
nameRegistryAddress = "$nameRegistry"
nameRegistryCodeHash = "$(code "$nameRegistry")"
accountFactoryAddress = "$accountFactory"
accountFactoryCodeHash = "$(code "$accountFactory")"
feeTokenAddress = "$dai"
feeTokenCodeHash = "$(code "$dai")"
aztecRegistryAddress = "$registry"
aztecRegistryCodeHash = "$(code "$registry")"
depositSIPAFactoryCodeHash = "$(pin deposit factoryCodeHash)"
depositSIPACodeHash = "$(pin deposit implementationCodeHash)"
registrationSIPAFactoryCodeHash = "$(pin registration factoryCodeHash)"
registrationSIPACodeHash = "$(pin registration implementationCodeHash)"
addPasskeySIPAFactoryCodeHash = "$(pin add_passkey factoryCodeHash)"
addPasskeySIPACodeHash = "$(pin add_passkey implementationCodeHash)"
registrationMin = "750000"
registrationFee = "$1"
initialBeneficiary = "$A0"
rollupVersion = "7"
feeTokenFunder = "$2"
VARS
}
rows_ethp() { # key=portal:token:maxSubsidy..., the subsidies of the rows; the code that prepare_name_core runs
  node --input-type=module -e "
    import { executorResource, rowResources } from '$ROOT/deployer/dist/names/name_core.js';
    const lines = process.argv.slice(1).map(arg => {
      const [key, rest] = arg.split('=');
      const [portal, codeHash, token, max] = rest.split(':');
      return rowResources(key, { portal, portalCodeHash: codeHash, token, priceFeed: '$feed',
        priceFeedCodeHash: '$(code "$feed")', config: ['1', max, '3'],
        sweepGasCeilings: { deposit: '290000', registration: '810000', add_passkey: '0' } });
    });
    const executor = executorResource({ address: '$executor', codeHash: '$(code "$executor")' });
    process.stdout.write([executor, ...lines].join('\n'));
  " "$@" > etherplan/name-core/rows.ethp
}
record_core_calls() { # keys...
  local subsidies='{}'
  for key in "$@"; do
    subsidies=$(jq -c --arg key "setDepositConfig_$key" \
      --argjson config "$(call "$(outputs name-core depositSubsidy_$key)" '$depositConfig()(uint128,uint128,uint128)' | awk '{print $1}' | jq -R . | jq -sc .)" \
      '. + {($key): $config}' <<< "$subsidies")
    for type in deposit registration add_passkey; do
      subsidies=$(jq -c --arg key "setSweepGasCeiling_${key}_$type" \
        --argjson ceiling "$(call "$(outputs name-core depositSubsidy_$key)" '$sweepGasCeilings(address)(bool,uint248)' "$(pin $type factory)" | awk '{print $1}' | jq -R . | jq -sc '[(.[0] == "true"), .[1]]')" \
        '. + {($key): $ceiling}' <<< "$subsidies")
    done
  done
  jq -n --arg controller "$(call "$nameRegistry" 'registrationController()(address)' | tr A-F a-f)" \
    --arg resolver "$(call "$nameRegistry" 'resolver()(address)' | tr A-F a-f)" \
    --argjson subsidies "$subsidies" \
    '{setRegistrationController: $controller, setResolver: $resolver} + $subsidies' > "$OUT/core-calls.json"
}
apply_core() { # registrationFee feeTokenFunder rows... (key:portal:token:maxSubsidy)
  local specs=() keys=() fee=$1 funder=$2; shift 2
  registration_ethp
  core_vars "$fee" "$funder"
  for row in "$@"; do
    IFS=: read -r key portal token max <<< "$row"
    specs+=("$key=$portal:$(code "$portal"):$token:$max"); keys+=("$key")
  done
  rows_ethp "${specs[@]}"
  apply_project name-core $core_mixer "$OUT/name-core.ethpvars" "$OUT/core-calls.json"
  record_registration
  record_core_calls "${keys[@]}"
}

say name-core: first deployment
echo '{}' > "$OUT/core-calls.json"; echo '{}' > "$OUT/table-calls.json"; echo '{}' > "$OUT/rows.json"
echo '{}' > "$OUT/registration-recorded.json"
sipa_pins
apply_core 500000 "$fpcDai1" "dai:$portalDai1:$dai:100"
controller1=$(outputs name-core registrationController); resolver=$(outputs name-core resolver)
check "$(call "$nameRegistry" 'registrationController()(address)')" "$controller1" 'registry points at the controller'
check "$(call "$nameRegistry" 'resolver()(address)')" "$resolver" 'registry points at the Resolver'
check "$(call "$controller1" 'FEE_TOKEN()(address)')" "$dai" 'controller settles registrations in the fee token'
for type in deposit registration add_passkey; do
  factory=$(pin $type factory)
  check "$(call "$factory" 'IMPLEMENTATION()(address)')" "$(pin $type implementation)" "$type factory created its implementation"
  check "$(call "$(pin $type implementation)" 'SIPA_FACTORY()(address)')" "$factory" "$type implementation names its factory"
done
check "$(outputs name-core registrationSIPAFactory)" "$(pin registration factory)" 'the registration factory is where the pins put it'
check "$(call "$resolver" 'DEPOSIT_SIPA_FACTORY()(address)')" "$(pin deposit factory)" 'Resolver predicts on the deposit factory'
check "$(allowed "$controller1" "$(pin registration factory)")" true 'the controller allows the registration factory'
check "$(call "$controller1" 'isBeneficiary(address)(bool)' "$fpcDai1")" true 'DAI FPC funder is a registration beneficiary'
check "$(call "$(outputs name-core depositSubsidy_dai)" 'PORTAL()(address)')" "$portalDai1" 'DAI subsidy serves the DAI Portal'
check "$(call "$(outputs name-core depositSubsidy_dai)" '$sweepGasCeilings(address)(bool,uint248)' "$(pin add_passkey factory)" | paste -sd' ' - | awk '{print $1, $2}')" 'true 0' 'the add-passkey factory is listed with no subsidy'

say forwarding table: first deployment with DAI, keyed by the factories
apply_table "$A0" "dai=$dai:$portalDai1"
table=$(outputs forwarding-table forwardingTable)
check "$(row_portal "$dai")" "$portalDai1" 'DAI row routes to the first DAI Portal'
check "$(row_tip "$dai" "$(pin deposit factory)")" 250000 'DAI deposit tip set for the deposit factory'
check "$(call "$resolver" 'approvedTable(address)(bool)' "$table")" true 'the Resolver approves the table'

say a second token joins the same table
apply_core 500000 "$fpcDai1" "dai:$portalDai1:$dai:100" "susds:$portalSusds:$susds:100"
check "$(outputs name-core registrationController)" "$controller1" 'controller kept'
check "$(call "$(outputs name-core depositSubsidy_susds)" 'PORTAL()(address)')" "$portalSusds" 'sUSDS subsidy serves the sUSDS Portal'
apply_table "$A0" "dai=$dai:$portalDai1" "susds=$susds:$portalSusds"
check "$(outputs forwarding-table forwardingTable)" "$table" 'table kept'
check "$(row_portal "$susds")" "$portalSusds" 'sUSDS row routes to the sUSDS Portal'
check "$(row_portal "$dai")" "$portalDai1" 'DAI row kept'

say forwarding table: a new DAI bridge on the same table is refused
status=0
write_rows "$OUT/rows.json" "dai=$dai:$portalDai2" "susds=$susds:$portalSusds" > "$OUT/replace.log" 2>&1 || status=$?
[[ $status -ne 0 ]] || { echo 'FAIL: a row replacement was not refused'; exit 1; }
grep -q 'a new bridge needs a new forwarding table ID' "$OUT/replace.log" || { echo 'FAIL: the row replacement failed for another reason'; exit 1; }
echo 'ok: row replacement refused'
check "$(row_portal "$dai")" "$portalDai1" 'DAI row kept'
status=0
cast send "$table" 'addRow(address,address,(address,uint128,uint128)[])' "$dai" "$portalDai2" "[($(pin deposit factory),0,1)]" --private-key $K0 --rpc-url "$ETH_RPC_URL" > "$OUT/move.log" 2>&1 || status=$?
[[ $status -ne 0 ]] || { echo 'FAIL: the table moved a listed row'; exit 1; }
grep -qi "$(cast sig 'ForwardingTable__TokenAlreadyListed(address)')" "$OUT/move.log" || { echo 'FAIL: the table did not refuse the move as TokenAlreadyListed'; exit 1; }
check "$(row_portal "$dai")" "$portalDai1" 'the table keeps the DAI row'

say deposit config, funder and beneficiary change in place
apply_core 500000 "$fpcDai2" "dai:$portalDai1:$dai:200" "susds:$portalSusds:$susds:100"
check "$(call "$controller1" 'isBeneficiary(address)(bool)' "$fpcDai2")" true 'new DAI FPC funder added'
check "$(call "$controller1" 'isBeneficiary(address)(bool)' "$fpcDai1")" true 'earlier DAI FPC funder stays'
check "$(call "$(outputs name-core depositSubsidy_dai)" '$depositConfig()(uint128,uint128,uint128)' | sed -n 2p | awk '{print $1}')" 200 'DAI deposit config updated in place'
apply_table "$A1" "dai=$dai:$portalDai1" "susds=$susds:$portalSusds"
check "$(call "$table" '$beneficiary()(address)')" "$A1" 'beneficiary repointed'

say name-core: a factory joins the whitelist of the controller before the NameRegistry repoint
jq --arg factory "$earlierFactory" '.registrationFactories += [$factory]' "$OUT/registration-recorded.json" > "$OUT/registration-next.json"
mv "$OUT/registration-next.json" "$OUT/registration-recorded.json"
apply_core 500000 "$fpcDai2" "dai:$portalDai1:$dai:200" "susds:$portalSusds:$susds:100"
check "$(outputs name-core registrationController)" "$controller1" 'controller kept'
check "$(allowed "$controller1" "$earlierFactory")" true 'the owner allowed the joining factory on the controller'

say name-core: registration fee change replaces the controller, which gets the whitelist before the repoint
apply_core 600000 "$fpcDai2" "dai:$portalDai1:$dai:200" "susds:$portalSusds:$susds:100"
controller2=$(outputs name-core registrationController)
[[ ${controller2,,} != "${controller1,,}" ]] && echo 'ok: controller replaced'
check "$(call "$nameRegistry" 'registrationController()(address)')" "$controller2" 'registry repointed to the new controller'
check "$(outputs name-core registrationSIPAFactory)" "$(pin registration factory)" 'registration factory kept'
check "$(allowed "$controller2" "$earlierFactory")" true 'the new controller allows the whitelisted factory'
check "$(allowed "$controller2" "$(pin registration factory)")" true 'the new controller allows the registration factory'
check "$(call "$controller2" 'isBeneficiary(address)(bool)' "$fpcDai2")" true 'the new controller has the DAI funder'

say name-core: the seed drops a factory that has no pending SIPA
dropped="[\"$earlierFactory\"]" apply_core 600000 "$fpcDai2" "dai:$portalDai1:$dai:200" "susds:$portalSusds:$susds:100"
check "$(outputs name-core registrationController)" "$controller2" 'controller kept'
check "$(allowed "$controller2" "$earlierFactory")" false 'the dropped factory left the whitelist'

say forwarding table: a listed token gains a SIPA factory
deposit_fees='{"deposit":{"sweepTip":"250000","beneficiaryFee":"0"}}'
usdc_fees='{"deposit":{"sweepTip":"250000","beneficiaryFee":"0"},"registration":{"sweepTip":"500000","beneficiaryFee":"0"}}'
echo '{}' > "$OUT/usdc-none.json"
row_fees=$deposit_fees write_rows "$OUT/usdc-none.json" "usdc=$usdc:$portalUsdc" > /dev/null
jq -n --arg portal "${portalUsdc,,}" --argjson factories "$(by_factory "$deposit_fees")" '{usdc: {portal: $portal, factories: $factories}}' > "$OUT/usdc-deposit.json"
row_fees=$usdc_fees write_rows "$OUT/usdc-deposit.json" "usdc=$usdc:$portalUsdc" > /dev/null
check "$(row_tip "$usdc" "$(pin registration factory)")" 500000 'USDC row gained the registration factory'
check "$(row_portal "$usdc")" "$portalUsdc" 'USDC row kept its Portal'

say forwarding table: a row changed outside the deployer stops the run
row_fees=$deposit_fees write_rows "$OUT/usdc-none.json" "usdt=$usdt:$portalUsdt" > /dev/null
cast send "$table" 'addFactories(address,(address,uint128,uint128)[])' "$usdt" "[($(pin registration factory),0,1)]" --private-key $K0 --rpc-url "$ETH_RPC_URL" > /dev/null
jq -n --arg portal "${portalUsdt,,}" --argjson factories "$(by_factory "$deposit_fees")" '{usdt: {portal: $portal, factories: $factories}}' > "$OUT/usdt-recorded.json"
status=0
row_fees=$usdc_fees write_rows "$OUT/usdt-recorded.json" "usdt=$usdt:$portalUsdt" > "$OUT/row-drift.log" 2>&1 || status=$?
[[ $status -ne 0 ]] || { echo 'FAIL: row drift was not detected'; exit 1; }
grep -o 'changed outside the deployer' "$OUT/row-drift.log" | head -1 && echo 'ok: row drift detected'

say name-core: a resolver change made outside the deployer stops the plan
cast send "$nameRegistry" 'updateResolver(address)' 0x000000000000000000000000000000000000dEaD --private-key $K0 --rpc-url "$ETH_RPC_URL" > /dev/null
status=0
dropped="[\"$earlierFactory\"]" apply_core 650000 "$fpcDai2" "dai:$portalDai1:$dai:200" "susds:$portalSusds:$susds:100" > "$OUT/drift.log" 2>&1 &
wait $! || status=$?
[[ $status -ne 0 ]] || { echo 'FAIL: drift was not detected'; exit 1; }
grep -o 'changed outside the deployer' "$OUT/drift.log" | head -1 && echo 'ok: drift detected'
say rehearsal passed
