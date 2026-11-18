#!/usr/bin/env bash
# Verify the journaled migration config and the pinned executor and subsidy before publication.
set -euo pipefail

[[ $# -eq 3 ]] || { echo 'usage: verify_migration_subsidy.sh INPUTS_JSON PINS_JSON OUTPUT_DIR' >&2; exit 2; }
inputs=$1
pins=$2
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

[[ $(config_of) == "$desired" ]] || { echo 'Etherplan did not apply the desired migration config' >&2; exit 1; }
warn_if_unfunded
