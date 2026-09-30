#!/usr/bin/env bash
# Simulate or submit the owner approval for one catalog host release.
# Portal ABI signatures beginning with $ are literal function names.
# shellcheck disable=SC2016
set -euo pipefail

mode=${1:-}
reference_file=${2:-}
transaction_hash=${3:-}
[[ $# -ge 2 && $# -le 3 && ( $mode == simulate || $mode == approve ) ]] || {
  echo 'usage: tee_pcr0_approval.sh {simulate|approve} HOST_REFERENCE_JSON [TRANSACTION_HASH]' >&2
  exit 2
}
[[ $mode == approve || -z $transaction_hash ]] || {
  echo 'transaction hash requires approve mode' >&2
  exit 2
}
: "${L1_RPC_URL:?L1_RPC_URL is required}"
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"

fail() { echo "TEE PCR0 approval: $*" >&2; exit 1; }
same_hex() { [[ ${1,,} == "${2,,}" ]]; }

[[ -z $transaction_hash || $transaction_hash =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'invalid transaction hash'

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

load_host() {
  cp "$reference_file" "$stage/reference.json"
  corepack yarn deploy fetch_catalog_object "$stage/reference.json" \
    "$stage/host-release.json" "$ENCLAVE_RELEASE_BUCKET" dev
  jq -e '.schemaVersion == 1 and .environment == "dev" and
    (.hostReleaseId | test("^enc-[a-z0-9-]{1,27}$")) and
    (.eif.path == ("oxide-poc/dev/artifacts/host/eif/" + .eif.sha256 + "/oxide.eif"))' \
    "$stage/host-release.json" >/dev/null || fail 'invalid host release'
  jq '.core' "$stage/host-release.json" > "$stage/core-ref.json"
  corepack yarn deploy fetch_catalog_object "$stage/core-ref.json" \
    "$stage/core.json" "$ENCLAVE_RELEASE_BUCKET" dev
  jq -e --slurpfile core "$stage/core.json" '
    (.bridgeContext.PORTAL_ADDRESS | ascii_downcase) == ($core[0].portal | ascii_downcase) and
    .bridgeContext.L1_CHAIN_ID == ($core[0].l1ChainId | tostring) and
    (.bridgeContext.L2_TOKEN_ADDRESS | ascii_downcase) == ($core[0].token | ascii_downcase) and
    .bridgeContext.ROLLUP_VERSION == $core[0].rollupVersion
  ' "$stage/host-release.json" >/dev/null || fail 'host release and core receipt disagree'

  manifest="$stage/host-release.json"
  source_commit=$(jq -er '.sourceCommit | select(test("^[a-f0-9]{40}$"))' "$manifest")
  expected_sha=$(jq -er .sha256 "$stage/reference.json")

  portal=$(jq -er '.bridgeContext.PORTAL_ADDRESS | select(test("^0x[0-9A-Fa-f]{40}$"))' "$manifest")
  l2_token=$(jq -er '.bridgeContext.L2_TOKEN_ADDRESS | select(test("^0x[0-9A-Fa-f]{64}$"))' "$manifest")
  chain_id=$(jq -er '.bridgeContext.L1_CHAIN_ID | select(test("^[1-9][0-9]*$"))' "$manifest")
  rollup_version=$(jq -er '.bridgeContext.ROLLUP_VERSION | select(test("^(0|[1-9][0-9]*)$"))' "$manifest")
  pcr0_hash=$(bash "$(dirname "$0")/check_tee_pcr0.sh" "$manifest")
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
  [[ $owner =~ ^0x[[:xdigit:]]{40}$ && ${owner:2} =~ [1-9a-fA-F] ]] ||
    fail 'Portal has no valid owner'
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
}

status=ready
transaction_sent=false
receipt_block=
printf 'null\n' > "$stage/checkpointed-token.json"
confirmations=${TEE_APPROVAL_CONFIRMATIONS:-12}
[[ $confirmations =~ ^[1-9][0-9]*$ ]] || fail 'TEE_APPROVAL_CONFIRMATIONS must be positive'

simulate_owner() {
  [[ $(cast call --from "$owner" "$portal" 'approveTeePcr0(bytes32)' "$pcr0_hash" \
    --block "$block" --rpc-url "$L1_RPC_URL") == 0x ]] || fail 'owner simulation returned an unexpected result'
}

submit_approval() {
  : "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required for approval}"
  : "${OWNER_KEYSTORE_PASSWORD_FILE:?OWNER_KEYSTORE_PASSWORD_FILE is required for approval}"
  local signer
  signer=$(cast wallet address --keystore "$OWNER_KEYSTORE" --password-file "$OWNER_KEYSTORE_PASSWORD_FILE")
  same_hex "$signer" "$owner" || fail 'keystore signer differs from Portal owner'
  simulate_owner

  transaction_hash=$(cast send "$portal" 'approveTeePcr0(bytes32)' "$pcr0_hash" \
    --rpc-url "$L1_RPC_URL" --chain "$chain_id" --keystore "$OWNER_KEYSTORE" \
    --password-file "$OWNER_KEYSTORE_PASSWORD_FILE" --async)
  [[ $transaction_hash =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'cast did not return a transaction hash'
  transaction_sent=true
  echo "Submitted PCR0 approval: $transaction_hash" >&2
}

verify_transaction() {
  local event_topic
  if [[ -n ${APPROVAL_TX_HASH_FILE:-} ]]; then
    mkdir -p "$(dirname "$APPROVAL_TX_HASH_FILE")"
    printf '%s\n' "$transaction_hash" > "$APPROVAL_TX_HASH_FILE"
  fi

  cast receipt "$transaction_hash" --confirmations "$confirmations" --json \
    --rpc-url "$L1_RPC_URL" > "$stage/receipt.json"
  cast tx "$transaction_hash" --json --rpc-url "$L1_RPC_URL" > "$stage/transaction.json"
  event_topic=$(cast sig-event 'TEEPcr0Approved(bytes32)')
  jq -e --arg hash "${transaction_hash,,}" --arg portal "${portal,,}" \
    --arg owner "${owner,,}" --arg pcr0 "${pcr0_hash,,}" \
    --arg event "${event_topic,,}" '
    (.transactionHash | ascii_downcase) == $hash and
    (.to | ascii_downcase) == $portal and
    (.from | ascii_downcase) == $owner and
    (.status == "0x1" or .status == "1" or .status == 1) and
    any(.logs[]; (.address | ascii_downcase) == $portal and
      (.topics[0] | ascii_downcase) == $event and
      (.topics[1] | ascii_downcase) == $pcr0)
  ' "$stage/receipt.json" > /dev/null || fail 'receipt does not prove successful Portal PCR0 approval'
  jq -e --arg hash "${transaction_hash,,}" --arg portal "${portal,,}" \
    --arg owner "${owner,,}" --arg calldata "${calldata,,}" '
    (.hash | ascii_downcase) == $hash and
    (.to | ascii_downcase) == $portal and
    (.from | ascii_downcase) == $owner and
    (.input | ascii_downcase) == $calldata
  ' "$stage/transaction.json" > /dev/null || fail 'transaction target, signer, or calldata differs from approval'
  [[ $(cast call "$portal" '$approvedTeePcr0(bytes32)(bool)' "$pcr0_hash" \
    --rpc-url "$L1_RPC_URL") == true ]] || fail 'PCR0 approval mapping is false after confirmation'
  receipt_block=$(jq -er .blockNumber "$stage/receipt.json")
}

write_record() {
  jq -n -S --arg mode "$mode" --arg status "$status" --arg sourceCommit "$source_commit" \
    --slurpfile manifest "$stage/reference.json" --slurpfile checkpointedToken "$stage/checkpointed-token.json" --arg portal "$portal" \
    --arg portalCodeHash "$code_hash" --arg owner "$owner" --arg chainId "$chain_id" \
    --arg manifestSha256 "$expected_sha" --arg block "$block" \
    --arg rollupVersion "$rollup_version" --arg l2Portal "$l2_portal" \
    --arg pcr0Hash "$pcr0_hash" --arg transactionData "$calldata" \
    --arg transactionHash "$transaction_hash" --arg blockNumber "$receipt_block" \
    --argjson confirmations "$confirmations" --argjson transactionSent "$transaction_sent" \
    '{schemaVersion: 1, mode: $mode, status: $status, sourceCommit: $sourceCommit,
      hostRelease: $manifest[0], hostReleaseSha256: $manifestSha256,
      chainId: $chainId, block: $block, portal: $portal,
      portalCodeHash: $portalCodeHash, owner: $owner, rollupVersion: $rollupVersion,
      l2Portal: $l2Portal, checkpointedToken: $checkpointedToken[0], pcr0Hash: $pcr0Hash, transactionData: $transactionData,
      transactionHash: (if $transactionHash == "" then null else $transactionHash end),
      blockNumber: (if $blockNumber == "" then null else $blockNumber end),
      confirmations: $confirmations, transactionSent: $transactionSent}'
}

load_host
inspect_portal
calldata=$(cast calldata 'approveTeePcr0(bytes32)' "$pcr0_hash")

if [[ $mode == simulate && $approved == false ]]; then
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
    submit_approval
  fi
  verify_transaction
  status=approved
fi

write_record
