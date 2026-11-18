#!/usr/bin/env bash
# Deploy one feature: its seed's Etherplan project under etherplan/features/, bound to the current revisions of the
# bridges that the seed names. Prints the feature revision reference on its last line.
set -euo pipefail

for name in TARGET_ENVIRONMENT FEATURE_ID FEATURE_RELEASE_BUCKET ETHERPLAN_DEPLOYERS ETHERPLAN_MAX_SPEND_WEI \
  PORTAL_OWNER; do
  [[ -n ${!name:-} ]] || { echo "Missing required environment variable: $name" >&2; exit 2; }
done
for name in L1_RPC_URL DEPLOYER_PRIVATE_KEY OWNER_KEYSTORE_JSON OWNER_KEYSTORE_PASSWORD; do
  [[ -n ${!name:-} ]] || { echo "Missing required secret: $name" >&2; exit 2; }
done
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
cd "$repo_root"
[[ -z $(git status --porcelain --untracked-files=all) ]] || {
  echo 'Feature deployment requires a clean, committed source tree' >&2
  exit 2
}
[[ -z ${GITHUB_SHA:-} || $(git rev-parse HEAD) == "$GITHUB_SHA" ]] || {
  echo 'Feature source commit differs from workflow commit' >&2
  exit 2
}
for command in aztec-forge anvil cast jq; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 2; }
done
export ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL}
export ETHERPLAN_REQUIRE_BACKEND=1

out="dist/feature-deployment/$TARGET_ENVIRONMENT/$FEATURE_ID"
mkdir -p "$out"
if [[ ${WAIT_FOR_BRIDGES:-false} == true ]]; then
  corepack yarn deploy wait_feature_bridges "$FEATURE_ID" "$FEATURE_RELEASE_BUCKET" "$GITHUB_SHA"
fi
corepack yarn deploy prepare_feature_inputs "$FEATURE_ID" "$out" "$FEATURE_RELEASE_BUCKET" > /dev/null
inputs="$out/inputs.json"
project=$(jq -er .project "$inputs")
project_dir="etherplan/features/$project"
workspace=$(jq -er .workspace "$inputs")
[[ $workspace == "$(bash deployer/bash/etherplan/etherplan_workspace.sh "$TARGET_ENVIRONMENT" "$FEATURE_ID")" ]] || {
  echo 'Feature workspace does not match TARGET_ENVIRONMENT and FEATURE_ID' >&2
  exit 2
}

umask 077
# Migration subsidy configuration signs with the owner keystore file.
if [[ $project == migration ]]; then
  temp_dir=$(mktemp -d)
  trap 'rm -r -- "$temp_dir"' EXIT
  printf '%s' "$OWNER_KEYSTORE_JSON" > "$temp_dir/owner.json"
  printf '%s' "$OWNER_KEYSTORE_PASSWORD" > "$temp_dir/owner-password"
  export OWNER_KEYSTORE="$temp_dir/owner.json"
  export OWNER_KEYSTORE_PASSWORD_FILE="$temp_dir/owner-password"
fi
OWNER_PRIVATE_KEY=$(bash deployer/bash/shared/decrypt_keystore.sh)
export OWNER_PRIVATE_KEY
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  printf '::add-mask::%s\n' "$OWNER_PRIVATE_KEY"
fi
ETHERPLAN_OWNER=$(cast wallet address --private-key "$OWNER_PRIVATE_KEY")
export ETHERPLAN_OWNER
[[ ${ETHERPLAN_OWNER,,} == "${PORTAL_OWNER,,}" ]] || {
  echo 'The owner keystore does not hold PORTAL_OWNER' >&2
  exit 2
}

# A constructor that creates a contract cannot be proved by receipt-block replay, so Etherplan pins those runtimes
# before it signs. feature_pins computes them on a fork of the L1 from the built artifacts.
corepack yarn deploy build_feature_l1_contracts "$inputs"
corepack yarn deploy feature_pins "$inputs" "$out" > /dev/null
var_args=(--pipeline --var-file "$(jq -er .varFile "$inputs")" --var-file "$repo_root/$out/pins.ethpvars")

plan="$project_dir/.etherplan/$workspace/plan.json"
corepack yarn deploy run_etherplan plan "$project_dir" "$workspace" "${var_args[@]}"
corepack yarn deploy check_feature_plan "$plan" "$out/pins.json"
cp "$plan" "$out/deployment-plan.json"
# Etherplan schedules owner calls with the owner signer before it applies them.
if jq -e '.pipeline.owner != null' "$plan" > /dev/null; then
  (cd "$project_dir" && node "$repo_root/node_modules/etherplan/dist/cli.js" schedule \
    --workspace "$workspace" --plan ".etherplan/$workspace/plan.json" \
    --deployers "$ETHERPLAN_DEPLOYERS" --owner "$ETHERPLAN_OWNER" "${var_args[@]}")
fi
corepack yarn deploy run_etherplan apply "$project_dir" "$workspace" "${var_args[@]}"

# A fresh plan reads Etherplan's verified creation proofs from remote state; it must reuse every resource.
corepack yarn deploy run_etherplan plan "$project_dir" "$workspace" "${var_args[@]}" > "$out/post-apply-plan.log"
cp "$plan" "$out/verified-plan.json"
jq -e 'all(.resources[]; .action == "reuse")' "$out/verified-plan.json" > /dev/null || {
  echo 'The plan after apply does not reuse and verify every feature resource' >&2
  exit 1
}
# Configure the migration subsidy before the record, so a failed call publishes nothing and a rerun tries again.
if [[ $project == migration ]]; then
  bash deployer/bash/feature/configure_migration_subsidy.sh "$inputs" "$out/pins.json" "$out"
fi
corepack yarn deploy publish_feature "$FEATURE_RELEASE_BUCKET" "$FEATURE_ID" "$inputs" > "$out/feature-ref.json"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then {
  echo "### Feature $FEATURE_ID"
  echo '```json'
  cat "$out/feature-ref.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"; fi
cat "$out/feature-ref.json"
