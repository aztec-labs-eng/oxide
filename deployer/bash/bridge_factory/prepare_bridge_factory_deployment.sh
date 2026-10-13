#!/usr/bin/env bash
# Turn one bridge factory's checked-in seed, its environment's chain and the host release of the deploy run into
# ignored deploy inputs and job environment.
set -euo pipefail

cd "$(dirname "$0")/../../.."

: "${BRIDGE_FACTORY_ID:?BRIDGE_FACTORY_ID is required}"
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${BRIDGE_FACTORY_RELEASE_BUCKET:?BRIDGE_FACTORY_RELEASE_BUCKET is required to read the host release}"
: "${HOST_RELEASE_REFERENCE:?HOST_RELEASE_REFERENCE is required: the host release whose PCR0 the TeeRegistry accepts}"

[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
  echo 'TARGET_ENVIRONMENT must be a 2-16 character lowercase DNS label' >&2
  exit 2
}

# prepare_bridge_factory_inputs checks the ID and reads
# environments/deployments/seeds/<environment>/bridge-factories/<bridge factory ID>.json.
output_dir="dist/bridge-factory-deployment/$TARGET_ENVIRONMENT/$BRIDGE_FACTORY_ID"
mkdir -p "$output_dir"

node deployer/dist/cli.js prepare_bridge_factory_inputs \
  "$BRIDGE_FACTORY_ID" "$TARGET_ENVIRONMENT" "$output_dir/main.ethpvars" "$BRIDGE_FACTORY_RELEASE_BUCKET" \
  > "$output_dir/inputs.json"

if [[ -n ${GITHUB_ENV:-} ]]; then
  jq -er --arg output_dir "$output_dir" '
    {
      BRIDGE_FACTORY_ID: .bridgeFactoryId,
      WORKSPACE: .workspace,
      ETHERPLAN_OWNER: .owner,
      EXPECTED_L1_GENESIS_HASH: .genesisHash,
      BRIDGE_FACTORY_ROLLUP_VERSION: .rollupVersion,
      BRIDGE_FACTORY_SEED_SHA256: .seedSha256,
      BRIDGE_FACTORY_OUTPUT_DIR: $output_dir,
      BRIDGE_FACTORY_VARS_FILE: .varFile,
      BRIDGE_FACTORY_PCR0: .pcr0
    }
    | to_entries[]
    | if (.value | type == "string" and (test("[\r\n]") | not))
      then "\(.key)=\(.value)"
      else error("Invalid bridge factory input environment value")
      end
  ' "$output_dir/inputs.json" >> "$GITHUB_ENV"
fi

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then {
  echo '### Bridge factory enclave measurement'
  echo 'The TeeRegistry of this bridge factory accepts only enclaves with this PCR0. It cannot change later.'
  echo '```json'
  jq '{bridgeFactoryId, hostRelease, pcr0, pcr0Hash, rollupVersion, owner}' "$output_dir/inputs.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"; fi

printf 'Prepared %s\n' "$output_dir/inputs.json"
