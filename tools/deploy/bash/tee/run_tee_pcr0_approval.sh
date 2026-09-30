#!/usr/bin/env bash
# Run the same PCR0 simulation and approval in the GitHub approval job.
set -euo pipefail

cd "$(dirname "$0")/../../../.."

[[ ${GITHUB_REF:-} == refs/heads/main ]] || {
  echo 'PCR0 approval must run from main' >&2
  exit 1
}
[[ $(git rev-parse HEAD) == "${GITHUB_SHA:-}" ]] || {
  echo 'Checkout does not match the workflow commit' >&2
  exit 1
}
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${HOST_RELEASE_REFERENCE:?HOST_RELEASE_REFERENCE is required}"
: "${L1_RPC_URL:?L1_RPC_URL is required}"
: "${OWNER_KEYSTORE_JSON:?OWNER_KEYSTORE_JSON is required}"
: "${OWNER_KEYSTORE_PASSWORD:?OWNER_KEYSTORE_PASSWORD is required}"

for command in aws cast jq node sha256sum; do
  command -v "$command" > /dev/null || {
    echo "Missing $command" >&2
    exit 1
  }
done

output_dir="$RUNNER_TEMP/tee-pcr0-approval"
mkdir -p "$output_dir"
printf '%s\n' "$HOST_RELEASE_REFERENCE" > "$output_dir/host-reference.json"

bash tools/deploy/bash/tee/tee_pcr0_approval.sh simulate \
  "$output_dir/host-reference.json" > "$output_dir/simulation.json"

umask 077
secret_dir=$(mktemp -d)
trap 'rm -rf -- "$secret_dir"' EXIT
printf '%s' "$OWNER_KEYSTORE_JSON" > "$secret_dir/owner.json"
printf '%s' "$OWNER_KEYSTORE_PASSWORD" > "$secret_dir/password"
unset OWNER_KEYSTORE_JSON OWNER_KEYSTORE_PASSWORD
export OWNER_KEYSTORE="$secret_dir/owner.json"
export OWNER_KEYSTORE_PASSWORD_FILE="$secret_dir/password"
export APPROVAL_TX_HASH_FILE="$output_dir/transaction-hash.txt"

args=(approve "$output_dir/host-reference.json")
if [[ -n ${EXISTING_TRANSACTION_HASH:-} ]]; then
  args+=("$EXISTING_TRANSACTION_HASH")
fi
bash tools/deploy/bash/tee/tee_pcr0_approval.sh "${args[@]}" \
  > "$output_dir/approval.json"

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    echo '### Portal PCR0 approval'
    echo '```json'
    cat "$output_dir/approval.json"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi
