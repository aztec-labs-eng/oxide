#!/usr/bin/env bash
# Deploy one bridge factory with Etherplan and publish its record: the refund verifiers, the CertManager and
# NitroValidator (or the seed's pins), the TeeRegistry for the host release's PCR0, and the PortalFactory. Every
# value of a bridge factory is fixed, so a rerun after the first revision only verifies it.
set -euo pipefail

for name in WORKSPACE TARGET_ENVIRONMENT BRIDGE_FACTORY_ID BRIDGE_FACTORY_VARS_FILE BRIDGE_FACTORY_OUTPUT_DIR \
  BRIDGE_FACTORY_RELEASE_BUCKET BRIDGE_FACTORY_SEED_SHA256 BRIDGE_FACTORY_ROLLUP_VERSION EXPECTED_L1_GENESIS_HASH \
  ETHERPLAN_DEPLOYERS ETHERPLAN_MAX_SPEND_WEI; do
  [[ -n ${!name:-} ]] || { echo "Missing required environment variable: $name" >&2; exit 2; }
done
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
expected_workspace=$(bash "$repo_root/deployer/bash/etherplan/etherplan_workspace.sh" \
  "$TARGET_ENVIRONMENT" "$BRIDGE_FACTORY_ID")
[[ $WORKSPACE == "$expected_workspace" ]] || {
  echo 'Bridge factory workspace does not match TARGET_ENVIRONMENT and BRIDGE_FACTORY_ID' >&2
  exit 2
}
for name in L1_RPC_URL DEPLOYER_PRIVATE_KEY; do
  [[ -n ${!name:-} ]] || { echo "Missing required secret: $name" >&2; exit 2; }
done
[[ -z $(git -C "$repo_root" status --porcelain --untracked-files=all) ]] || {
  echo 'Bridge factory deployment requires a clean, committed source tree' >&2
  exit 2
}
source_commit=$(git -C "$repo_root" rev-parse HEAD)
[[ -z ${GITHUB_SHA:-} || $source_commit == "$GITHUB_SHA" ]] || {
  echo 'Bridge factory source commit differs from workflow commit' >&2
  exit 2
}
[[ $BRIDGE_FACTORY_SEED_SHA256 =~ ^[a-f0-9]{64}$ && $BRIDGE_FACTORY_ROLLUP_VERSION =~ ^(0|[1-9][0-9]*)$ ]] || {
  echo 'Invalid bridge factory seed hash or rollup version' >&2
  exit 2
}
[[ $EXPECTED_L1_GENESIS_HASH =~ ^0x[[:xdigit:]]{64}$ ]] || { echo 'Invalid expected L1 genesis hash' >&2; exit 2; }
output_dir=$BRIDGE_FACTORY_OUTPUT_DIR
[[ $output_dir == dist/bridge-factory-deployment/* || $output_dir == .context/* ]] || {
  echo 'BRIDGE_FACTORY_OUTPUT_DIR must be under dist/bridge-factory-deployment or .context' >&2
  exit 2
}
git -C "$repo_root" check-ignore -q -- "$output_dir/bridge-factory.json" || {
  echo 'BRIDGE_FACTORY_OUTPUT_DIR must be gitignored' >&2
  exit 2
}
cd "$repo_root"
[[ -f "$output_dir/seed-ref.json" ]] || {
  echo 'Publish the bridge factory seed before deploying its contracts' >&2
  exit 2
}
jq -e --arg sha "$BRIDGE_FACTORY_SEED_SHA256" '.sha256 == $sha' "$output_dir/seed-ref.json" >/dev/null
inputs="$output_dir/inputs.json"
[[ -f $inputs ]] || { echo "Missing prepared bridge factory inputs: $inputs" >&2; exit 2; }
[[ -f $BRIDGE_FACTORY_VARS_FILE ]] || {
  echo "Missing generated bridge factory variables file: $BRIDGE_FACTORY_VARS_FILE" >&2
  exit 2
}
for command in corepack aztec-nargo aztec-bb aztec-forge cast jq; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 2; }
done
[[ -f node_modules/etherplan/dist/cli.js ]] || { echo 'Install root Yarn dependencies before deploying' >&2; exit 2; }
export ETH_RPC_URL=${ETH_RPC_URL:-$L1_RPC_URL}
actual_genesis_hash=$(cast block 0 --field hash --rpc-url "$L1_RPC_URL")
[[ ${actual_genesis_hash,,} == "${EXPECTED_L1_GENESIS_HASH,,}" ]] || {
  echo 'L1 RPC genesis block does not match the environment chain' >&2
  exit 2
}

corepack yarn deploy:build
deploy_cli=(node "$repo_root/deployer/dist/cli.js")
if [[ ! -f l1-contracts/node_modules/@aztec-foundation/l1-artifacts/package.json ||
      ! -f l1-contracts/.deps/nitro-validator/src/NitroValidator.sol ||
      ! -f l1-contracts/.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol ]]; then
  "${deploy_cli[@]}" setup_l1_dependencies
fi
"${deploy_cli[@]}" build_refund_verifiers
"${deploy_cli[@]}" build_bridge_l1_contracts --refund-verifiers

# Once the factory has a revision, the plan must reuse every resource at the recorded addresses.
"${deploy_cli[@]}" bridge_factory_current "$BRIDGE_FACTORY_RELEASE_BUCKET" "$BRIDGE_FACTORY_ID" "$output_dir"
var_args=(--var-file "$BRIDGE_FACTORY_VARS_FILE")
plan="etherplan/bridge-factory/.etherplan/$WORKSPACE/plan.json"
"${deploy_cli[@]}" run_etherplan plan etherplan/bridge-factory "$WORKSPACE" --pipeline "${var_args[@]}"
if [[ -f $output_dir/current-bridge-factory.json ]]; then
  "${deploy_cli[@]}" check_bridge_factory_plan "$plan" "$output_dir/current-bridge-factory.json"
fi
"${deploy_cli[@]}" run_etherplan apply etherplan/bridge-factory "$WORKSPACE" --pipeline "${var_args[@]}"

# A fresh plan reads Etherplan's verified creation proofs from remote state.
# Keep the deployment plan as evidence before replacing its local saved path.
cp "$plan" "$output_dir/deployment-plan.json"
"${deploy_cli[@]}" run_etherplan plan etherplan/bridge-factory "$WORKSPACE" --pipeline "${var_args[@]}" \
  > "$output_dir/post-apply-plan.log"
cp "$plan" "$output_dir/verified-plan.json"

backend_args=()
backend=$(bash deployer/bash/etherplan/etherplan_backend_config.sh bridge-factory "$WORKSPACE")
if [[ -n $backend ]]; then
  backend_args=(--backend "$backend")
  AWS_REGION=$(jq -er '.region' "$backend")
  export AWS_REGION
fi
(cd etherplan/bridge-factory && node "$repo_root/node_modules/etherplan/dist/cli.js" output \
  --workspace "$WORKSPACE" "${backend_args[@]}") > "$output_dir/etherplan-output.json"

# build_refund_verifiers wrote these keys above and matched their verifiers to the checked-in ones.
vk_sha256() { sha256sum "dist/refund_verifiers/keys/$1/vk" | cut -d' ' -f1; }
frozen_notes_vk=$(vk_sha256 frozen_notes_refund)
frozen_deposits_vk=$(vk_sha256 frozen_deposits_refund)
unprocessed_deposit_vk=$(vk_sha256 unprocessed_deposit_refund)
[[ $frozen_notes_vk =~ ^[0-9a-f]{64}$ && $frozen_deposits_vk =~ ^[0-9a-f]{64}$ &&
   $unprocessed_deposit_vk =~ ^[0-9a-f]{64}$ ]] || {
  echo 'Refund verifier keys are missing or unreadable' >&2
  exit 1
}

# A seed can pin an existing CertManager and NitroValidator; otherwise the factory deploys its own.
jq -e --slurpfile output "$output_dir/etherplan-output.json" --argjson chainId "$(cast chain-id --rpc-url "$L1_RPC_URL")" \
  --arg genesis "$EXPECTED_L1_GENESIS_HASH" '
  select(all(.resources[]; .action == "reuse")) |
  $output[0].addresses as $addresses |
  def proof($id):
    [.resources[] | select(.id == $id and .observation.status == "verified") | .observation.creationProof] |
    select(length == 1) | .[0] |
    select((.address | ascii_downcase) == ($addresses[$id] | ascii_downcase) and .chain.id == $chainId and
      (.chain.genesisHash | ascii_downcase) == ($genesis | ascii_downcase) and
      (.blockNumber | test("^[1-9][0-9]*$")) and (.transactionHash | test("^0x[0-9a-fA-F]{64}$"))) |
    {blockNumber, transactionHash, blockHash, codeHash};
  def tee($pinned; $deployed):
    if $addresses[$pinned] then
      if $addresses[$deployed] then error("both pinned and deployed \($deployed) are present")
      else $addresses[$pinned] end
    else $addresses[$deployed] end;
  select($output[0].chain.id == $chainId) |
  {l1ChainId: $chainId,
   teeRegistry: $addresses["contract:teeRegistry"], portalFactory: $addresses["contract:portalFactory"],
   certManager: tee("external:teeCertManager"; "contract:certManager"),
   nitroValidator: tee("external:teeNitroValidator"; "contract:nitroValidator"),
   frozenNotesRefundVerifier: $addresses["contract:frozenNotesVerifier"],
   frozenDepositsRefundVerifier: $addresses["contract:frozenDepositsVerifier"],
   unprocessedDepositRefundVerifier: $addresses["contract:unprocessedDepositVerifier"],
   teeRegistryDeployment: proof("contract:teeRegistry"),
   portalFactoryDeployment: proof("contract:portalFactory")}
' "$output_dir/verified-plan.json" > "$output_dir/contracts.json" || {
  echo 'The plan after apply does not reuse and verify every bridge factory contract' >&2
  exit 1
}

jq -e --arg bridgeFactoryId "$BRIDGE_FACTORY_ID" --arg environment "$TARGET_ENVIRONMENT" \
    --arg workspace "$WORKSPACE" --arg sourceCommit "$source_commit" \
    --arg rollupVersion "$BRIDGE_FACTORY_ROLLUP_VERSION" --arg genesisHash "$EXPECTED_L1_GENESIS_HASH" \
    --arg frozenNotesVk "$frozen_notes_vk" --arg frozenDepositsVk "$frozen_deposits_vk" \
    --arg unprocessedDepositVk "$unprocessed_deposit_vk" \
    --slurpfile contracts "$output_dir/contracts.json" --slurpfile seed "$output_dir/seed-ref.json" '
  select(.bridgeFactoryId == $bridgeFactoryId and .rollupVersion == $rollupVersion) |
  {stage: "verified", environment: $environment, bridgeFactoryId: $bridgeFactoryId, workspace: $workspace,
   sourceCommit: $sourceCommit, seed: $seed[0], l1GenesisHash: $genesisHash, rollupVersion: $rollupVersion,
   rollup, hostRelease, pcr0, pcr0Hash, owner,
   frozenNotesRefundVkSha256: $frozenNotesVk, frozenDepositsRefundVkSha256: $frozenDepositsVk,
   unprocessedDepositRefundVkSha256: $unprocessedDepositVk} + $contracts[0]
' "$inputs" > "$output_dir/bridge-factory.json"

# The PortalFactory must answer for the record: its owner deploys every Portal of the factory.
factory_owner=$(cast call "$(jq -er .portalFactory "$output_dir/bridge-factory.json")" 'owner()(address)' \
  --rpc-url "$L1_RPC_URL")
[[ ${factory_owner,,} == "$(jq -er '.owner | ascii_downcase' "$output_dir/bridge-factory.json")" ]] || {
  echo "PortalFactory owner $factory_owner differs from the environment Portal owner" >&2
  exit 1
}

"${deploy_cli[@]}" publish_bridge_factory "$output_dir/bridge-factory.json" "$BRIDGE_FACTORY_RELEASE_BUCKET" \
  > "$output_dir/bridge-factory-ref.json"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then {
  echo '### Bridge factory deployment'
  echo '```json'
  cat "$output_dir/bridge-factory-ref.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"; fi
