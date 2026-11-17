#!/usr/bin/env bash
# Rehearses the migration feature on Anvil against mock Portals, as deploy_feature runs it without the catalog: the
# pins, the pipeline plan and its check, schedule, apply, the repeat plan, and subsidy configuration. A withdrawal
# of the old Portal that names the executor deposits into the new Portal. A second configuration changes nothing, and
# a new config is set.
# It needs Foundry, the built deployer (corepack yarn deploy:build) and the MigrationExecutor artifacts in
# dist/l1_contracts. It uses the local Etherplan workspace "rehearsal".
set -euo pipefail
S=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$S/../../.." && pwd)
W=rehearsal
P=etherplan/features/migration
CONFIGURE=deployer/bash/feature/configure_migration_subsidy.sh
cd "$ROOT"
rm -rf "$P/.etherplan/$W"
OUT=$ROOT/dist/feature-rehearsal
rm -rf "$OUT"; mkdir -p "$OUT"
port=8549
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
# The Portal owner signs setConfig from a keystore, as in deploy_feature.
mkdir "$OUT/keys"
printf 'rehearsal' > "$OUT/password"
cast wallet import owner --private-key $K0 --keystore-dir "$OUT/keys" --unsafe-password rehearsal > /dev/null
export OWNER_KEYSTORE=$OUT/keys/owner OWNER_KEYSTORE_PASSWORD_FILE=$OUT/password
deploy() {
  forge create --root "$S/mocks" "src/Mocks.sol:$1" --private-key $K0 --rpc-url "$ETH_RPC_URL" --broadcast --json \
    ${2:+--constructor-args "${@:2}"} 2>/dev/null | jq -r .deployedTo
}
code() { cast codehash "$1" --rpc-url "$ETH_RPC_URL"; }
call() { cast call "$1" "$2" "${@:3}" --rpc-url "$ETH_RPC_URL"; }
say() { printf '\n=== %s\n' "$*"; }
check() { [[ ${1,,} == "${2,,}" ]] && echo "ok: $3" || { echo "FAIL: $3 ($1 != $2)"; exit 1; }; }
cli() { node deployer/dist/cli.js "$@"; }

dai=$(deploy MockToken); feed=$(deploy MockFeed)
newPortal=$(deploy MockPortal "$dai"); oldPortal=$(deploy MockPortal "$dai")
# The code hash of the channel's OperationExecutor that the subsidy pays.
executorCode=0x$(printf 'e%.0s' {1..64})

# What prepare_feature_inputs writes for a seed that binds the new DAI bridge as destination.
cat > "$OUT/feature.ethpvars" <<VARS
chainId = 31337
mixer = "oxide/rehearsal/fea-mig-dai-r1"
owner = "$A0"
destinationPortal = "$newPortal"
destinationPortalCodeHash = "$(code "$newPortal")"
destinationUnderlying = "$dai"
sourcePortal = "$oldPortal"
sourcePortalCodeHash = "$(code "$oldPortal")"
payoutToken = "$dai"
payoutTokenCodeHash = "$(code "$dai")"
priceFeed = "$feed"
priceFeedCodeHash = "$(code "$feed")"
operationExecutorCodeHash = "$executorCode"
VARS
inputs() { # targetRelayerProfit maxSubsidyPerOperation minMigratedAmount
  jq -n --arg varFile "$OUT/feature.ethpvars" --arg owner "$A0" --arg profit "$1" --arg max "$2" --arg min "$3" \
    '{project: "migration", workspace: "rehearsal", varFile: $varFile,
      configure: {owner: $owner, targetRelayerProfit: $profit, maxSubsidyPerOperation: $max, minMigratedAmount: $min}}' \
    > "$OUT/inputs.json"
}
config_of() { call "$1" '$config()(uint128,uint128,uint128)' | cut -d' ' -f1 | paste -sd,; }

say 'deploy the feature as deploy_feature does'
inputs 100 2000 30
cli feature_pins "$OUT/inputs.json" "$OUT" > /dev/null
vars=(--pipeline --var-file "$OUT/feature.ethpvars" --var-file "$OUT/pins.ethpvars")
plan=$P/.etherplan/$W/plan.json
cli run_etherplan plan $P $W "${vars[@]}" > /dev/null
cli check_feature_plan "$plan" "$OUT/pins.json"
jq -c '[.resources[] | select(.action != "reuse") | "\(.action) \(.id)"]' "$plan"
if jq -e '.pipeline.owner != null' "$plan" > /dev/null; then
  (cd "$P" && node "$ROOT/node_modules/etherplan/dist/cli.js" schedule \
    --workspace "$W" --plan ".etherplan/$W/plan.json" \
    --deployers "$ETHERPLAN_DEPLOYERS" --owner "$ETHERPLAN_OWNER" "${vars[@]}") > /dev/null
fi
cli run_etherplan apply $P $W "${vars[@]}" > /dev/null
cli run_etherplan plan $P $W "${vars[@]}" > /dev/null
jq -e 'all(.resources[]; .action == "reuse")' "$plan" > /dev/null && echo 'ok: the repeat plan reuses every resource'
bash "$CONFIGURE" "$OUT/inputs.json" "$OUT/pins.json" "$OUT" | tee "$OUT/configure.log"
grep -q 'WARNING: the migration subsidy .* holds no payout token' "$OUT/configure.log" ||
  { echo 'FAIL: no warning for an unfunded subsidy'; exit 1; }
echo 'ok: subsidy configuration warns that the subsidy holds no payout token'

executor=$(jq -er .migrationExecutor.address "$OUT/pins.json")
subsidy=$(jq -er '.migrationExecutor.created[0].address' "$OUT/pins.json")
(cd $P && node "$ROOT/node_modules/etherplan/dist/cli.js" output --workspace $W) > "$OUT/output.json"
node --input-type=module -e "
  import { readFileSync } from 'node:fs';
  import { verifiedContracts } from '$ROOT/deployer/dist/feature/feature_record.js';
  const plan = JSON.parse(readFileSync('$plan', 'utf8'));
  const output = JSON.parse(readFileSync('$OUT/output.json', 'utf8'));
  console.log(JSON.stringify(verifiedContracts(plan, output.addresses)));
" > "$OUT/contracts.json"
check "$(jq -er .migrationExecutor.address "$OUT/contracts.json")" "$executor" 'the record has the executor'
check "$(jq -er '.migrationExecutor.created[0].address' "$OUT/contracts.json")" "$subsidy" 'the record has the subsidy'
check "$(call "$executor" 'SOURCE_PORTAL()(address)')" "$oldPortal" 'executor source Portal'
check "$(call "$executor" 'DESTINATION_PORTAL()(address)')" "$newPortal" 'executor destination Portal'
check "$(call "$executor" 'SUBSIDY()(address)')" "$subsidy" 'executor subsidy'
check "$(call "$subsidy" 'owner()(address)')" "$A0" 'subsidy owner'
check "$(call "$subsidy" 'TOKEN()(address)')" "$dai" 'subsidy payout token'
check "$(call "$subsidy" 'PRICE_FEED()(address)')" "$feed" 'subsidy price feed'
check "$(call "$subsidy" 'OPERATION_EXECUTOR_CODEHASH()(bytes32)')" "$executorCode" 'subsidy pays the channel executor code'
check "$(config_of "$subsidy")" 100,2000,30 'subsidy config'

say 'a second configure changes nothing'
bash "$CONFIGURE" "$OUT/inputs.json" "$OUT/pins.json" "$OUT" | grep -q 'has the config already' && echo 'ok: no transaction'

say 'a withdrawal of the old Portal that names the executor deposits into the new Portal'
commitment=0x$(printf '1%.0s' {1..64})
cast send "$dai" 'mint(address,uint256)' "$oldPortal" 500 --private-key $K0 --rpc-url "$ETH_RPC_URL" > /dev/null
cast send "$oldPortal" 'withdrawTo(address,uint256,bytes32)' "$executor" 500 "$commitment" --private-key $K0 \
  --rpc-url "$ETH_RPC_URL" > /dev/null
check "$(call "$newPortal" 'deposited(bytes32)(uint256)' "$commitment")" 500 'new Portal credited the commitment'
check "$(call "$dai" 'balanceOf(address)(uint256)' "$executor")" 0 'executor holds nothing'

say 'a new config in the seed'
inputs 200 4000 60
bash "$CONFIGURE" "$OUT/inputs.json" "$OUT/pins.json" "$OUT"
check "$(config_of "$subsidy")" 200,4000,60 'new subsidy config'

say 'a config that does not fit uint128 is refused'
inputs 100 340282366920938463463374607431768211456 30
if bash "$CONFIGURE" "$OUT/inputs.json" "$OUT/pins.json" "$OUT" 2> "$OUT/range.err"; then
  echo 'FAIL: subsidy configuration accepted a config above uint128'
  exit 1
fi
grep -q 'fits uint128' "$OUT/range.err" && echo 'ok: refused'
say 'rehearsal passed'
