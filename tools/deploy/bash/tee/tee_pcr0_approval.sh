#!/usr/bin/env bash
# Simulate or submit the owner approval for one pinned release manifest.
# Portal ABI signatures beginning with $ are literal function names.
# shellcheck disable=SC2016
set -euo pipefail

mode=${1:-}
reference_file=${2:-}
transaction_hash=${3:-}
[[ $# -ge 2 && $# -le 3 && ( $mode == simulate || $mode == approve ) ]] || {
  echo 'usage: tee_pcr0_approval.sh {simulate|approve} MANIFEST_REFERENCE_JSON [TRANSACTION_HASH]' >&2
  exit 2
}
[[ $mode == approve || -z $transaction_hash ]] || {
  echo 'transaction hash requires approve mode' >&2
  exit 2
}
: "${L1_RPC_URL:?L1_RPC_URL is required}"
: "${EXPECTED_PORTAL_ADDRESS:?EXPECTED_PORTAL_ADDRESS is required}"

fail() { echo "TEE PCR0 approval: $*" >&2; exit 1; }
same_hex() { [[ ${1,,} == "${2,,}" ]]; }

[[ $EXPECTED_PORTAL_ADDRESS =~ ^0x[[:xdigit:]]{40}$ ]] || fail 'invalid expected Portal address'
[[ -z $transaction_hash || $transaction_hash =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'invalid transaction hash'
if [[ $mode == approve ]]; then
  : "${EXPECTED_OWNER_ADDRESS:?EXPECTED_OWNER_ADDRESS is required for approval}"
  : "${EXPECTED_PCR0_HASH:?EXPECTED_PCR0_HASH is required for approval}"
  [[ $EXPECTED_OWNER_ADDRESS =~ ^0x[[:xdigit:]]{40}$ ]] || fail 'invalid expected owner address'
  [[ $EXPECTED_PCR0_HASH =~ ^0x[[:xdigit:]]{64}$ ]] || fail 'invalid expected PCR0 hash'
fi

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

load_manifest() {
  # Accept the publisher receipt, combined release receipt, or a bare reference.
  jq -ec '.enclave.manifest // .manifest // . |
    {bucket, key, versionId, sha256} |
    select(all(.[]; type == "string"))' "$reference_file" > "$stage/reference.json"
  IFS=$'\t' read -r bucket key version_id expected_sha < <(
    jq -r '[.bucket, .key, .versionId, .sha256] | @tsv' "$stage/reference.json")
  [[ $bucket =~ ^[a-z0-9][a-z0-9.-]+$ ]] || fail 'invalid manifest bucket'
  [[ $version_id =~ ^[^[:space:]]+$ && $version_id != null ]] || fail 'invalid manifest version'
  [[ $expected_sha =~ ^[a-f0-9]{64}$ ]] || fail 'invalid manifest SHA256'

  local region=${AWS_REGION:-eu-west-2} response manifest eif_sha actual_sha expected_root
  [[ $region == eu-west-2 ]] || fail 'the first fleet is scoped to eu-west-2'
  response=$(aws s3api get-object --bucket "$bucket" --key "$key" \
    --version-id "$version_id" --region "$region" --output json --no-cli-pager \
    "$stage/release.json")
  [[ $(jq -er .VersionId <<< "$response") == "$version_id" ]] ||
    fail 'S3 returned a different manifest version'
  actual_sha=$(sha256sum "$stage/release.json" | cut -d' ' -f1)
  [[ $actual_sha == "$expected_sha" ]] || fail 'manifest SHA256 mismatch'

  manifest="$stage/release.json"
  jq -e '.schemaVersion == 1' "$manifest" > /dev/null || fail 'unsupported release manifest schema'
  source_commit=$(jq -er '.sourceCommit | select(test("^[a-f0-9]{40}$"))' "$manifest")
  eif_sha=$(jq -er '.eifSha256 | select(test("^[a-f0-9]{64}$"))' "$manifest")
  expected_root="artifacts/enclave/$source_commit/$eif_sha"
  [[ $key == "$expected_root/release.json" ]] || fail 'manifest key disagrees with its contents'
  [[ $(jq -er .eifObjectKey "$manifest") == "$expected_root/oxide.eif" ]] || fail 'invalid EIF key'

  portal=$(jq -er '.bridgeContext.PORTAL_ADDRESS | select(test("^0x[0-9A-Fa-f]{40}$"))' "$manifest")
  chain_id=$(jq -er '.bridgeContext.L1_CHAIN_ID | select(test("^[1-9][0-9]*$"))' "$manifest")
  rollup_version=$(jq -er '.bridgeContext.ROLLUP_VERSION | select(test("^(0|[1-9][0-9]*)$"))' "$manifest")
  same_hex "$portal" "$EXPECTED_PORTAL_ADDRESS" || fail 'manifest Portal differs from expected Portal'
  pcr0_hash=$(bash "$(dirname "$0")/check_tee_pcr0.sh" "$manifest")
  if [[ $mode == approve ]]; then
    same_hex "$pcr0_hash" "$EXPECTED_PCR0_HASH" || fail 'manifest PCR0 hash differs from reviewed hash'
  fi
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
  if [[ -n ${EXPECTED_PORTAL_CODE_HASH:-} ]]; then
    same_hex "$code_hash" "$EXPECTED_PORTAL_CODE_HASH" || fail 'Portal code hash differs from expected hash'
  fi

  owner=$(read_portal 'owner()(address)')
  [[ $owner =~ ^0x[[:xdigit:]]{40}$ && ${owner:2} =~ [1-9a-fA-F] ]] ||
    fail 'Portal has no valid owner'
  if [[ $mode == approve ]]; then
    same_hex "$owner" "$EXPECTED_OWNER_ADDRESS" || fail 'on-chain owner differs from expected owner'
  fi
  onchain_rollup=$(cast to-dec "$(read_portal 'ROLLUP_VERSION()')")
  [[ $onchain_rollup == "$rollup_version" ]] || fail 'Portal rollup version differs from manifest'
  initialized=$(read_portal '$initialized()(bool)')
  [[ $initialized == true ]] || fail 'Portal is not initialized'
  l2_portal=$(read_portal '$l2Portal()(bytes32)')
  [[ $l2_portal =~ ^0x[[:xdigit:]]{64}$ && ${l2_portal:2} =~ [1-9a-fA-F] ]] ||
    fail 'Portal has no valid L2 recipient'
  approved=$(read_portal '$approvedTeePcr0(bytes32)(bool)' "$pcr0_hash")
  [[ $approved == true || $approved == false ]] || fail 'invalid PCR0 approval state'
}

status=ready
transaction_sent=false
receipt_block=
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
  local receipt transaction event_topic
  if [[ -n ${APPROVAL_TX_HASH_FILE:-} ]]; then
    mkdir -p "$(dirname "$APPROVAL_TX_HASH_FILE")"
    printf '%s\n' "$transaction_hash" > "$APPROVAL_TX_HASH_FILE"
  fi

  receipt=$(cast receipt "$transaction_hash" --confirmations "$confirmations" --json --rpc-url "$L1_RPC_URL")
  transaction=$(cast tx "$transaction_hash" --json --rpc-url "$L1_RPC_URL")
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
  ' <<< "$receipt" > /dev/null || fail 'receipt does not prove successful Portal PCR0 approval'
  jq -e --arg hash "${transaction_hash,,}" --arg portal "${portal,,}" \
    --arg owner "${owner,,}" --arg calldata "${calldata,,}" '
    (.hash | ascii_downcase) == $hash and
    (.to | ascii_downcase) == $portal and
    (.from | ascii_downcase) == $owner and
    (.input | ascii_downcase) == $calldata
  ' <<< "$transaction" > /dev/null || fail 'transaction target, signer, or calldata differs from approval'
  [[ $(cast call "$portal" '$approvedTeePcr0(bytes32)(bool)' "$pcr0_hash" \
    --rpc-url "$L1_RPC_URL") == true ]] || fail 'PCR0 approval mapping is false after confirmation'
  receipt_block=$(jq -er .blockNumber <<< "$receipt")
}

write_record() {
  jq -n -S --arg mode "$mode" --arg status "$status" --arg sourceCommit "$source_commit" \
    --slurpfile manifest "$stage/reference.json" --arg portal "$portal" \
    --arg portalCodeHash "$code_hash" --arg owner "$owner" --arg chainId "$chain_id" \
    --arg manifestSha256 "$expected_sha" --arg block "$block" \
    --arg rollupVersion "$rollup_version" --arg l2Portal "$l2_portal" \
    --arg pcr0Hash "$pcr0_hash" --arg transactionData "$calldata" \
    --arg transactionHash "$transaction_hash" --arg blockNumber "$receipt_block" \
    --argjson confirmations "$confirmations" --argjson transactionSent "$transaction_sent" \
    '{schemaVersion: 1, mode: $mode, status: $status, sourceCommit: $sourceCommit,
      manifest: $manifest[0], manifestSha256: $manifestSha256,
      chainId: $chainId, block: $block, portal: $portal,
      portalCodeHash: $portalCodeHash, owner: $owner, rollupVersion: $rollupVersion,
      l2Portal: $l2Portal, pcr0Hash: $pcr0Hash, transactionData: $transactionData,
      transactionHash: (if $transactionHash == "" then null else $transactionHash end),
      blockNumber: (if $blockNumber == "" then null else $blockNumber end),
      confirmations: $confirmations, transactionSent: $transactionSent}'
}

load_manifest
inspect_portal
calldata=$(cast calldata 'approveTeePcr0(bytes32)' "$pcr0_hash")

if [[ $mode == simulate && $approved == false ]]; then
  simulate_owner
elif [[ $approved == true && -z $transaction_hash ]]; then
  status=alreadyApproved
elif [[ $mode == approve ]]; then
  if [[ -z $transaction_hash ]]; then
    submit_approval
  fi
  verify_transaction
  status=approved
fi

write_record
