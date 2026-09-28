#!/usr/bin/env bash
# Turn one checked-in target into ignored deploy inputs and job environment.
set -euo pipefail

cd "$(dirname "$0")/../../../.."

: "${TARGET_FILE:?TARGET_FILE is required}"
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"

[[ $TARGET_FILE =~ ^[a-z0-9-]+\.json$ ]] || {
  echo 'TARGET_FILE must be a JSON filename under deployments/targets' >&2
  exit 2
}
[[ ${#TARGET_ENVIRONMENT} -ge 2 && ${#TARGET_ENVIRONMENT} -le 16 &&
   $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]*[a-z0-9]$ ]] || {
  echo 'TARGET_ENVIRONMENT must be a short lowercase environment name' >&2
  exit 2
}

output_dir="dist/core-deployment/$TARGET_ENVIRONMENT/${TARGET_FILE%.json}"
mkdir -p "$output_dir"

node tools/deploy/prepare_core_target.mjs \
  "$TARGET_FILE" "$TARGET_ENVIRONMENT" "$output_dir/main.ethpvars" \
  > "$output_dir/target.json"

if [[ -n ${GITHUB_ENV:-} ]]; then
  jq -er --arg output_dir "$output_dir" '
    {
      BRIDGE_ID: .bridgeId,
      WORKSPACE: .workspace,
      ETHERPLAN_OWNER: .owner,
      EXPECTED_L1_GENESIS_HASH: .genesisHash,
      CORE_ROLLUP_VERSION: .rollupVersion,
      CORE_TARGET_SHA256: .targetSha256,
      CORE_OUTPUT_DIR: $output_dir,
      CORE_VARS_FILE: .varFile,
      CORE_FPC_BENEFICIARY: .fpcBeneficiary,
      CORE_CLAIM_FPC_CLASS_ID: .claimFpcClassId,
      CORE_CLAIM_FPC_SALT: .claimFpcSalt,
      L2_DEPLOYMENT_SALT: .l2TokenSalt
    }
    | to_entries[]
    | if (.value | type == "string" and (test("[\r\n]") | not))
      then "\(.key)=\(.value)"
      else error("Invalid core target environment value")
      end
  ' "$output_dir/target.json" >> "$GITHUB_ENV"
fi

printf 'Prepared %s\n' "$output_dir/target.json"
