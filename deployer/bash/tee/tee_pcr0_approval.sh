#!/usr/bin/env bash
# Simulate or submit the owner approval for one catalog host release, or renounce
# Portal ownership once a ready fleet runs that approved release.
# Portal ABI signatures beginning with $ are literal function names.
# shellcheck disable=SC2016
set -euo pipefail

mode=${1:-}
reference_file=${2:-}
transaction_hash=${3:-}
fleet_reference_file=
[[ $# -ge 2 && $# -le 3 && ( $mode == simulate || $mode == approve ) ]] ||
  [[ $# -eq 3 && $mode == renounce ]] || {
  echo 'usage: tee_pcr0_approval.sh {simulate|approve} HOST_REFERENCE_JSON [TRANSACTION_HASH]' >&2
  echo '       tee_pcr0_approval.sh renounce HOST_REFERENCE_JSON FLEET_REFERENCE_JSON' >&2
  exit 2
}
[[ $mode != renounce ]] || { fleet_reference_file=$3; transaction_hash=; }
[[ $mode == approve || -z $transaction_hash ]] || {
  echo 'transaction hash requires approve mode' >&2
  exit 2
}
: "${L1_RPC_URL:?L1_RPC_URL is required}"
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"

fail() { echo "TEE PCR0 approval: $*" >&2; exit 1; }
same_hex() { [[ ${1,,} == "${2,,}" ]]; }

root=$(cd "$(dirname "$0")/../../.." && pwd -P)
catalog_prefix=$(jq -er .catalogPrefix "$root/environments/profiles/$TARGET_ENVIRONMENT.json")
[[ $catalog_prefix =~ ^[A-Za-z0-9/._-]+/$ && $catalog_prefix != *..* ]] || fail 'invalid catalog prefix'

[[ -z $transaction_hash || $transaction_hash =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'invalid transaction hash'

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

load_host() {
  cp "$reference_file" "$stage/reference.json"
  corepack yarn deploy fetch_catalog_object "$stage/reference.json" \
    "$stage/host-release.json" "$ENCLAVE_RELEASE_BUCKET" "$TARGET_ENVIRONMENT"
  jq -e --arg env "$TARGET_ENVIRONMENT" --arg prefix "$catalog_prefix" '.environment == $env and
    (.hostReleaseId | test("^enc-[a-z0-9-]{1,27}$")) and
    (.eif.path == ($prefix + "artifacts/host/eif/" + .eif.sha256 + "/oxide.eif")) and
    .requires.bridge.kind == "bridge" and .requires.bridge.pin == "identity" and
    (.requires.bridge.ref.path == ($prefix + "deployments/bridge/" + .requires.bridge.id + "/" +
      .requires.bridge.ref.sha256 + ".json"))' \
    "$stage/host-release.json" >/dev/null || fail 'invalid host release'
  # The bridge revision the host was built with, which must be one of the bridge's.
  jq '.requires.bridge.ref' "$stage/host-release.json" > "$stage/bridge-ref.json"
  corepack yarn deploy fetch_catalog_object "$stage/bridge-ref.json" \
    "$stage/bridge.json" "$ENCLAVE_RELEASE_BUCKET" "$TARGET_ENVIRONMENT"
  jq -e --slurpfile bridge "$stage/bridge.json" '
    $bridge[0].kind == "bridge" and $bridge[0].id == .requires.bridge.id and
    $bridge[0].anchorSha256 == .requires.bridge.anchorSha256 and
    (.bridgeContext.PORTAL_ADDRESS | ascii_downcase) == ($bridge[0].portal | ascii_downcase) and
    .bridgeContext.L1_CHAIN_ID == ($bridge[0].l1ChainId | tostring) and
    (.bridgeContext.L2_TOKEN_ADDRESS | ascii_downcase) == ($bridge[0].token | ascii_downcase) and
    .bridgeContext.ROLLUP_VERSION == $bridge[0].rollupVersion
  ' "$stage/host-release.json" >/dev/null || fail 'host release and bridge receipt disagree'

  manifest="$stage/host-release.json"
  source_commit=$(jq -er '.sourceCommit | select(test("^[a-f0-9]{40}$"))' "$manifest")
  expected_sha=$(jq -er .sha256 "$stage/reference.json")

  portal=$(jq -er '.bridgeContext.PORTAL_ADDRESS | select(test("^0x[0-9A-Fa-f]{40}$"))' "$manifest")
  l2_token=$(jq -er '.bridgeContext.L2_TOKEN_ADDRESS | select(test("^0x[0-9A-Fa-f]{64}$"))' "$manifest")
  chain_id=$(jq -er '.bridgeContext.L1_CHAIN_ID | select(test("^[1-9][0-9]*$"))' "$manifest")
  rollup_version=$(jq -er '.bridgeContext.ROLLUP_VERSION | select(test("^(0|[1-9][0-9]*)$"))' "$manifest")
  pcr0_hash=$(bash "$(dirname "$0")/check_tee_pcr0.sh" "$manifest")
}

# A verified fleet receipt proves a host from this release registered and answered a sealed request.
load_fleet() {
  cp "$fleet_reference_file" "$stage/fleet-ref.json"
  jq -e --arg prefix "$catalog_prefix" '.path | startswith($prefix + "deployments/fleet/")' \
    "$stage/fleet-ref.json" >/dev/null || fail 'fleet reference is not a fleet receipt'
  corepack yarn deploy fetch_catalog_object "$stage/fleet-ref.json" \
    "$stage/fleet.json" "$ENCLAVE_RELEASE_BUCKET" "$TARGET_ENVIRONMENT"
  # The fleet depends on its bridge by identity; its own bridge revision need not be the host's.
  jq -e --arg env "$TARGET_ENVIRONMENT" --slurpfile host "$stage/reference.json" \
    --slurpfile manifest "$manifest" '
    .kind == "fleet" and .stage == "ready" and .environment == $env and
    .host == $host[0] and .requires.bridge.kind == "bridge" and
    .requires.bridge.id == $manifest[0].requires.bridge.id and
    .requires.bridge.anchorSha256 == $manifest[0].requires.bridge.anchorSha256 and
    .readiness.ready == true and .readiness.hostReleaseId == $manifest[0].hostReleaseId
  ' "$stage/fleet.json" >/dev/null || fail 'fleet is not ready on this host release'
}

read_portal() {
  cast call "$portal" "$@" --block "$block" --rpc-url "$L1_RPC_URL"
}

inspect_portal() {
  local code onchain_rollup initialized
  block=$(cast block-number --rpc-url "$L1_RPC_URL")
  [[ $(cast chain-id --rpc-url "$L1_RPC_URL") == "$chain_id" ]] || fail 'L1 chain differs from manifest'
  code=$(cast code "$portal" --block "$block" --rpc-url "$L1_RPC_URL")
  [[ $code =~ ^0x[[:xdigit:]]+$ ]] || fail 'Portal has no runtime code'
  code_hash=$(cast keccak "$code")

  owner=$(read_portal 'owner()(address)')
  [[ $owner =~ ^0x[[:xdigit:]]{40}$ ]] || fail 'Portal has no valid owner'
  renounced=false
  [[ ${owner:2} =~ [1-9a-fA-F] ]] || renounced=true
  onchain_rollup=$(cast to-dec "$(read_portal 'ROLLUP_VERSION()')")
  [[ $onchain_rollup == "$rollup_version" ]] || fail 'Portal rollup version differs from manifest'
  rollup=$(read_portal 'ROLLUP()(address)')
  [[ $rollup =~ ^0x[[:xdigit:]]{40}$ ]] || fail 'Portal returned an invalid Rollup address'
  initialized=$(read_portal '$initialized()(bool)')
  [[ $initialized == true ]] || fail 'Portal is not initialized'
  l2_portal=$(read_portal '$l2Portal()(bytes32)')
  [[ $l2_portal =~ ^0x[[:xdigit:]]{64}$ && ${l2_portal:2} =~ [1-9a-fA-F] ]] ||
    fail 'Portal has no valid L2 recipient'
  same_hex "$l2_portal" "$l2_token" || fail 'Portal L2 recipient differs from manifest'
  approved=$(read_portal '$approvedTeePcr0(bytes32)(bool)' "$pcr0_hash")
  [[ $approved == true || $approved == false ]] || fail 'invalid PCR0 approval state'
  # A renounced Portal approves nothing new, but a PCR0 it approved earlier stays approved.
  if [[ $renounced == true && $mode != renounce ]]; then
    [[ $approved == true ]] || fail 'Portal ownership is renounced; this PCR0 can no longer be approved'
    [[ -z $transaction_hash ]] || fail 'Portal ownership is renounced; check the approval without a transaction hash'
  fi
}

status=ready
transaction_sent=false
receipt_block=
printf 'null\n' > "$stage/checkpointed-token.json"
printf 'null\n' > "$stage/fleet-ref.json"
confirmations=${TEE_APPROVAL_CONFIRMATIONS:-1}
[[ $confirmations =~ ^[1-9][0-9]*$ ]] || fail 'TEE_APPROVAL_CONFIRMATIONS must be positive'

simulate_owner() {
  [[ $(cast call --from "$owner" "$portal" "${owner_call[@]}" \
    --block "$block" --rpc-url "$L1_RPC_URL") == 0x ]] || fail 'owner simulation returned an unexpected result'
}

submit_owner_call() {
  : "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required for $mode}"
  : "${OWNER_KEYSTORE_PASSWORD_FILE:?OWNER_KEYSTORE_PASSWORD_FILE is required for $mode}"
  local signer
  signer=$(cast wallet address --keystore "$OWNER_KEYSTORE" --password-file "$OWNER_KEYSTORE_PASSWORD_FILE")
  same_hex "$signer" "$owner" || fail 'keystore signer differs from Portal owner'
  simulate_owner

  transaction_hash=$(cast send "$portal" "${owner_call[@]}" \
    --rpc-url "$L1_RPC_URL" --chain "$chain_id" --keystore "$OWNER_KEYSTORE" \
    --password-file "$OWNER_KEYSTORE_PASSWORD_FILE" --async)
  [[ $transaction_hash =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'cast did not return a transaction hash'
  transaction_sent=true
  echo "Submitted Portal $mode: $transaction_hash" >&2
}

verify_transaction() {
  local topics
  if [[ -n ${APPROVAL_TX_HASH_FILE:-} ]]; then
    mkdir -p "$(dirname "$APPROVAL_TX_HASH_FILE")"
    printf '%s\n' "$transaction_hash" > "$APPROVAL_TX_HASH_FILE"
  fi

  cast receipt "$transaction_hash" --confirmations "$confirmations" --json \
    --rpc-url "$L1_RPC_URL" > "$stage/receipt.json"
  cast tx "$transaction_hash" --json --rpc-url "$L1_RPC_URL" > "$stage/transaction.json"
  topics=$(printf '%s\n' "${event_topics[@]}" | jq -R ascii_downcase | jq -s -c .)
  jq -e --arg hash "${transaction_hash,,}" --arg portal "${portal,,}" \
    --arg owner "${owner,,}" --argjson topics "$topics" '
    (.transactionHash | ascii_downcase) == $hash and
    (.to | ascii_downcase) == $portal and
    (.from | ascii_downcase) == $owner and
    (.status == "0x1" or .status == "1" or .status == 1) and
    any(.logs[]; (.address | ascii_downcase) == $portal and
      [.topics[] | ascii_downcase] == $topics)
  ' "$stage/receipt.json" > /dev/null || fail "receipt does not prove successful Portal $mode"
  jq -e --arg hash "${transaction_hash,,}" --arg portal "${portal,,}" \
    --arg owner "${owner,,}" --arg calldata "${calldata,,}" '
    (.hash | ascii_downcase) == $hash and
    (.to | ascii_downcase) == $portal and
    (.from | ascii_downcase) == $owner and
    (.input | ascii_downcase) == $calldata
  ' "$stage/transaction.json" > /dev/null || fail "transaction target, signer, or calldata differs from $mode"
  if [[ $mode == renounce ]]; then
    same_hex "$(cast call "$portal" 'owner()(address)' --rpc-url "$L1_RPC_URL")" "$(printf '0x%040x' 0)" ||
      fail 'Portal owner is not zero after confirmation'
  else
    [[ $(cast call "$portal" '$approvedTeePcr0(bytes32)(bool)' "$pcr0_hash" \
      --rpc-url "$L1_RPC_URL") == true ]] || fail 'PCR0 approval mapping is false after confirmation'
  fi
  receipt_block=$(jq -er .blockNumber "$stage/receipt.json")
}

write_record() {
  jq -n -S --arg mode "$mode" --arg status "$status" --arg sourceCommit "$source_commit" \
    --slurpfile manifest "$stage/reference.json" --slurpfile checkpointedToken "$stage/checkpointed-token.json" \
    --slurpfile fleet "$stage/fleet-ref.json" --arg portal "$portal" \
    --arg portalCodeHash "$code_hash" --arg owner "$owner" --arg chainId "$chain_id" \
    --arg manifestSha256 "$expected_sha" --arg block "$block" \
    --arg rollupVersion "$rollup_version" --arg l2Portal "$l2_portal" \
    --arg pcr0Hash "$pcr0_hash" --arg transactionData "$calldata" \
    --arg transactionHash "$transaction_hash" --arg blockNumber "$receipt_block" \
    --argjson confirmations "$confirmations" --argjson transactionSent "$transaction_sent" \
    '{mode: $mode, status: $status, sourceCommit: $sourceCommit,
      hostRelease: $manifest[0], hostReleaseSha256: $manifestSha256, fleet: $fleet[0],
      chainId: $chainId, block: $block, portal: $portal,
      portalCodeHash: $portalCodeHash, owner: $owner, rollupVersion: $rollupVersion,
      l2Portal: $l2Portal, checkpointedToken: $checkpointedToken[0], pcr0Hash: $pcr0Hash, transactionData: $transactionData,
      transactionHash: (if $transactionHash == "" then null else $transactionHash end),
      blockNumber: (if $blockNumber == "" then null else $blockNumber end),
      confirmations: $confirmations, transactionSent: $transactionSent}'
}

load_host
[[ $mode != renounce ]] || load_fleet
inspect_portal
if [[ $mode == renounce ]]; then
  owner_call=('renounceOwnership()')
  event_topics=("$(cast sig-event 'OwnershipTransferred(address,address)')"
    "0x000000000000000000000000${owner:2}" "$(printf '0x%064x' 0)")
else
  owner_call=('approveTeePcr0(bytes32)' "$pcr0_hash")
  event_topics=("$(cast sig-event 'TEEPcr0Approved(bytes32)')" "$pcr0_hash")
fi
calldata=$(cast calldata "${owner_call[@]}")

if [[ $mode == renounce ]]; then
  # Renounce only after this release's PCR0 is approved; no PCR0 can be approved afterwards.
  [[ $approved == true ]] || fail 'PCR0 is not approved on the Portal'
  if [[ $renounced == true ]]; then
    status=alreadyRenounced
  else
    submit_owner_call
    verify_transaction
    status=renounced
  fi
elif [[ $mode == simulate && $approved == false ]]; then
  simulate_owner
elif [[ $approved == true && -z $transaction_hash ]]; then
  status=alreadyApproved
elif [[ $mode == approve ]]; then
  if [[ -z $transaction_hash ]]; then
    if [[ $approved == false ]]; then
      : "${AZTEC_NODE_URL:?AZTEC_NODE_URL is required for approval}"
      node "$(dirname "$0")/../../dist/cli.js" check_checkpointed_l2_token \
        "$l2_token" "$portal" "$chain_id" "$rollup" > "$stage/checkpointed-token.json"
    fi
    submit_owner_call
  fi
  verify_transaction
  status=approved
fi

write_record
