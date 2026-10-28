#!/usr/bin/env bash
# Turn one bridge's checked-in seed and its environment's chain into ignored deploy inputs and job environment.
set -euo pipefail

cd "$(dirname "$0")/../../.."

: "${BRIDGE_ID:?BRIDGE_ID is required}"
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${BRIDGE_RELEASE_BUCKET:?BRIDGE_RELEASE_BUCKET is required to read the bridge factory}"

[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
  echo 'TARGET_ENVIRONMENT must be a 2-16 character lowercase DNS label' >&2
  exit 2
}

# prepare_bridge_inputs checks the bridge ID, reads environments/deployments/seeds/<environment>/bridges/<bridge ID>.json
# and the current revision of the bridge factory, and asks its PortalFactory for the Portal address. The bridge factory
# is REQUESTED_BRIDGE_FACTORY_ID, or the bridge factory of the bridge's current revision when it is empty.
output_dir="dist/bridge-deployment/$TARGET_ENVIRONMENT/$BRIDGE_ID"
mkdir -p "$output_dir"

node deployer/dist/cli.js prepare_bridge_inputs \
  "$BRIDGE_ID" "$TARGET_ENVIRONMENT" "$output_dir/main.ethpvars" "$BRIDGE_RELEASE_BUCKET" \
  ${REQUESTED_BRIDGE_FACTORY_ID:+"$REQUESTED_BRIDGE_FACTORY_ID"} > "$output_dir/inputs.json"

if [[ -n ${GITHUB_ENV:-} ]]; then
  jq -er --arg output_dir "$output_dir" '
    {
      BRIDGE_ID: .bridgeId,
      WORKSPACE: .workspace,
      ETHERPLAN_OWNER: .owner,
      EXPECTED_L1_GENESIS_HASH: .genesisHash,
      BRIDGE_ROLLUP_VERSION: .rollupVersion,
      BRIDGE_SEED_SHA256: .seedSha256,
      BRIDGE_OUTPUT_DIR: $output_dir,
      BRIDGE_VARS_FILE: .varFile,
      BRIDGE_FPC_BENEFICIARY: .fpcBeneficiary,
      BRIDGE_CLAIM_FPC_CLASS_ID: .claimFpcClassId,
      BRIDGE_CLAIM_FPC_SALT: .claimFpcSalt,
      BRIDGE_CLAIM_FPC_PASSWORD_HASH: .claimFpcPasswordHash,
      BRIDGE_FACTORY_ID: .bridgeFactoryId
    }
    | to_entries[]
    | if (.value | type == "string" and (test("[\r\n]") | not))
      then "\(.key)=\(.value)"
      else error("Invalid bridge input environment value")
      end
  ' "$output_dir/inputs.json" >> "$GITHUB_ENV"
fi

printf 'Prepared %s\n' "$output_dir/inputs.json"
