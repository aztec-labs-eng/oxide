#!/usr/bin/env bash
# Sets the config of the MigrationSubsidy that the migration executor created, from the owner key. deploy_feature runs
# this migration step after Etherplan apply and before it publishes the feature record.
#   INPUTS_JSON   the prepare_feature_inputs output; its `configure` object has the variables below
#   PINS_JSON     the feature_pins output
#   OUTPUT_DIR    where the setConfig receipt goes
# It needs L1_RPC_URL, and OWNER_KEYSTORE when it sends. It sends setConfig only when the config on chain differs.
# prepare_feature_inputs checks the uint128 variables before apply; this script checks them again before any chain
# call. The deployer does not fund the subsidy, so the script prints a warning when the subsidy holds no payout token.
set -euo pipefail

[[ $# -eq 3 ]] || { echo 'usage: configure_migration_subsidy.sh INPUTS_JSON PINS_JSON OUTPUT_DIR' >&2; exit 2; }
inputs=$1
pins=$2
output_dir=$3
: "${L1_RPC_URL:?L1_RPC_URL is required}"

uint128_max=340282366920938463463374607431768211455
desired_config=()
for name in targetRelayerProfit maxSubsidyPerOperation minMigratedAmount; do
  value=$(jq -er --arg name "$name" '.configure[$name] | strings' "$inputs") || {
    echo "The feature seed sets no $name decimal string" >&2
    exit 2
  }
  [[ $value =~ ^(0|[1-9][0-9]{0,38})$ && (${#value} -lt 39 || ! $value > $uint128_max) ]] || {
    echo "$name must be a decimal that fits uint128" >&2
    exit 2
  }
  desired_config+=("$value")
done
desired=$(printf '%s\n' "${desired_config[@]}")

lower() { tr '[:upper:]' '[:lower:]'; }
pin() { jq -er ".migrationExecutor | $1" "$pins"; }
executor=$(pin .address)
subsidy=$(cast call "$executor" 'SUBSIDY()(address)' --rpc-url "$L1_RPC_URL")
subsidy_owner=$(cast call "$subsidy" 'owner()(address)' --rpc-url "$L1_RPC_URL")
[[ $(cast codehash "$executor" --rpc-url "$L1_RPC_URL") == "$(pin .codeHash)" &&
   $(lower <<<"$subsidy") == "$(pin '.created[] | select(.getter == "SUBSIDY") | .address' | lower)" &&
   $(cast codehash "$subsidy" --rpc-url "$L1_RPC_URL") == "$(pin '.created[] | select(.getter == "SUBSIDY") | .codeHash')" &&
   $(lower <<<"$subsidy_owner") == "$(jq -er .configure.owner "$inputs" | lower)" ]] || {
  echo "The migration executor $executor and its subsidy differ from the computed pins or owner" >&2
  exit 1
}

# Prints the config, one decimal per line. cast appends a scientific form to a large number, so keep only the first
# word of each line.
config_of() { cast call "$subsidy" '$config()(uint128,uint128,uint128)' --rpc-url "$L1_RPC_URL" | cut -d' ' -f1; }

# The deployer does not fund the subsidy. Until the owner transfers payout tokens to it, it pays no subsidy.
warn_if_unfunded() {
  local token balance message
  token=$(cast call "$subsidy" 'TOKEN()(address)' --rpc-url "$L1_RPC_URL")
  balance=$(cast call "$token" 'balanceOf(address)(uint256)' "$subsidy" --rpc-url "$L1_RPC_URL" | cut -d' ' -f1)
  [[ $balance == 0 ]] || return 0
  message="WARNING: the migration subsidy $subsidy holds no payout token $token. Fund it manually: transfer $token to $subsidy."
  echo "$message"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then echo "> $message" >> "$GITHUB_STEP_SUMMARY"; fi
}

if [[ $(config_of) == "$desired" ]]; then
  echo "The migration subsidy $subsidy has the config already"
  warn_if_unfunded
  exit 0
fi
: "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required to set the migration subsidy config}"
[[ -f $OWNER_KEYSTORE ]] || { echo "Owner keystore does not exist: $OWNER_KEYSTORE" >&2; exit 2; }
password_args=()
if [[ -n ${OWNER_KEYSTORE_PASSWORD_FILE:-} ]]; then
  password_args=(--password-file "$OWNER_KEYSTORE_PASSWORD_FILE")
fi
send_started=$SECONDS
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
node "$root/deployer/dist/cli.js" with_key_lease features/migration "$(jq -er .workspace "$inputs")" \
  "$subsidy_owner" cast send "$subsidy" 'setConfig(uint128,uint128,uint128)' "${desired_config[@]}" \
  --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" "${password_args[@]}" \
  --confirmations "${L1_CONFIRMATIONS:-1}" --json > "$output_dir/migration-config.json"
status=$(jq -er '.status' "$output_dir/migration-config.json")
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
node "$root/deployer/dist/cli.js" record_receipt_waits script features/migration \
  "$(jq -er .workspace "$inputs")" "$output_dir/migration-config.json" "$((SECONDS - send_started))"
[[ $status == 0x1 || $status == 1 ]] || { echo "setConfig of $subsidy failed with status $status" >&2; exit 1; }
[[ $(config_of) == "$desired" ]] || { echo "The config of the migration subsidy $subsidy differs after setConfig" >&2; exit 1; }
echo "Set the config of the migration subsidy $subsidy"
warn_if_unfunded
