#!/usr/bin/env bash
# Fetch the core receipt and check its Portal before building the host.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
output_dir=dist/tee-release

fail() {
  echo "TEE release preparation: $*" >&2
  exit 2
}

require_env() {
  [[ -n ${!1:-} ]] || fail "$1 is required"
}

for name in CORE_RECEIPT_REFERENCE ENCLAVE_RELEASE_BUCKET L1_RPC_URL \
  EXPECTED_BUILDX_VERSION EXPECTED_NITRO_BLOBS_SHA256; do
  require_env "$name"
done

[[ -z ${GITHUB_REF:-} || $GITHUB_REF == refs/heads/main ]] ||
  fail 'TEE releases must run from main'

source_commit=$(git rev-parse HEAD)
[[ -z ${GITHUB_SHA:-} || $GITHUB_SHA == "$source_commit" ]] ||
  fail 'Checkout differs from the workflow commit'

[[ -z $(git status --porcelain --untracked-files=all) ]] ||
  fail 'TEE release requires a clean, committed source tree'

for tool in cast docker nitro-cli aws jq sha256sum; do
  command -v "$tool" >/dev/null || fail "Missing $tool"
done

[[ $(nproc) -ge 8 ]] || fail 'TEE builder needs at least 8 CPUs'
nproc
free -h
df -h .

rm -rf -- "$output_dir" dist/enclave-release
mkdir -p "$output_dir"
printf '%s\n' "$CORE_RECEIPT_REFERENCE" > "$output_dir/core-ref.json"

corepack yarn deploy fetch_core_receipt \
  "$output_dir/core-ref.json" "$output_dir/core.json" "$ENCLAVE_RELEASE_BUCKET"

bridge_id=$(jq -er .bridgeId "$output_dir/core.json")
[[ $bridge_id == brg-* ]] || fail 'Core bridge ID must start with brg-'

fleet_id="flt-${bridge_id#brg-}"
# The fleet ID grammar of tools/deploy/src/lib/unit_id.ts.
[[ $fleet_id =~ ^flt-[0-9]+$ && ${#fleet_id} -le 32 ]] ||
  fail "Derived fleet ID is invalid: $fleet_id"
printf '%s\n' "$fleet_id" > "$output_dir/fleet-id"

portal=$(jq -er .portal "$output_dir/core.json")
token=$(jq -er .token "$output_dir/core.json")
chain_id=$(jq -er .l1ChainId "$output_dir/core.json")
genesis_hash=$(jq -er .l1GenesisHash "$output_dir/core.json")
rollup=$(jq -er .rollup "$output_dir/core.json")
rollup_version=$(jq -er .rollupVersion "$output_dir/core.json")

[[ $portal =~ ^0x[[:xdigit:]]{40}$ ]] || fail 'Invalid Portal address'
[[ $token =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'Invalid L2 token address'
[[ $chain_id =~ ^[1-9][0-9]*$ ]] || fail 'Invalid L1 chain ID'
[[ $rollup_version =~ ^(0|[1-9][0-9]*)$ ]] || fail 'Invalid rollup version'

[[ $(cast chain-id --rpc-url "$L1_RPC_URL") == "$chain_id" ]] ||
  fail 'L1 chain differs from the core receipt'

actual_genesis=$(cast block 0 --field hash --rpc-url "$L1_RPC_URL")
actual_rollup=$(cast call "$portal" 'ROLLUP()(address)' --rpc-url "$L1_RPC_URL")
actual_version=$(cast to-dec "$(cast call "$portal" 'ROLLUP_VERSION()' --rpc-url "$L1_RPC_URL")")
initialized=$(cast call "$portal" "\$initialized()(bool)" --rpc-url "$L1_RPC_URL")
actual_token=$(cast call "$portal" "\$l2Portal()(bytes32)" --rpc-url "$L1_RPC_URL")

[[ ${actual_genesis,,} == "${genesis_hash,,}" ]] ||
  fail 'L1 genesis differs from the core receipt'
[[ ${actual_rollup,,} == "${rollup,,}" ]] ||
  fail 'Portal Rollup differs from the core receipt'
[[ $actual_version == "$rollup_version" ]] ||
  fail 'Portal version differs from the core receipt'
[[ $initialized == true ]] || fail 'Portal is not initialized'
[[ ${actual_token,,} == "${token,,}" ]] ||
  fail 'Portal token differs from the core receipt'

printf 'Prepared host build for %s\n' "$bridge_id"
