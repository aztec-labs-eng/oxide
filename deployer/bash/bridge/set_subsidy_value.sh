#!/usr/bin/env bash
# Sets one policy value of a subsidy contract from the owner key. deploy_bridge runs it after Etherplan apply.
#   OUTPUT_DIR  where the receipt of the transaction goes, as LABEL.json
#   LABEL       the name of the value, for the receipt and the messages
#   SUBSIDY     the subsidy contract
#   GETTER      the cast signature of the getter, with its outputs
#   SETTER      the cast signature of the setter
#   DESIRED     the value that GETTER must print, one decimal per line. More than one line is sent as one tuple.
#   KEY         the arguments of GETTER, which are also the first arguments of SETTER
# It needs L1_RPC_URL, and OWNER_KEYSTORE when it sends. It sends SETTER only when the value on chain differs.
set -euo pipefail

[[ $# -ge 6 ]] || {
  echo 'usage: set_subsidy_value.sh OUTPUT_DIR LABEL SUBSIDY GETTER SETTER DESIRED [KEY]...' >&2
  exit 2
}
output_dir=$1 label=$2 subsidy=$3 getter=$4 setter=$5 desired=$6
key=("${@:7}")
: "${L1_RPC_URL:?L1_RPC_URL is required}"

# cast appends a scientific form to a large number, so keep only the first word of each line.
current_value() {
  cast call "$subsidy" "$getter" "${key[@]}" --rpc-url "$L1_RPC_URL" | cut -d' ' -f1
}
[[ $(current_value) == "$desired" ]] && exit 0
: "${OWNER_KEYSTORE:?OWNER_KEYSTORE is required to set a subsidy value}"
[[ -f $OWNER_KEYSTORE ]] || { echo "Owner keystore does not exist: $OWNER_KEYSTORE" >&2; exit 2; }
password_args=()
if [[ -n ${OWNER_KEYSTORE_PASSWORD_FILE:-} ]]; then
  password_args=(--password-file "$OWNER_KEYSTORE_PASSWORD_FILE")
fi
value=$(paste -sd, - <<<"$desired")
[[ $desired != *$'\n'* ]] || value="($value)"
cast send "$subsidy" "$setter" "${key[@]}" "$value" \
  --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" "${password_args[@]}" \
  --confirmations "${L1_CONFIRMATIONS:-1}" --json > "$output_dir/$label.json"
status=$(jq -er '.status' "$output_dir/$label.json")
[[ $status == 0x1 || $status == 1 ]] || { echo "$label failed with status $status" >&2; exit 1; }
[[ $(current_value) == "$desired" ]] || {
  echo "The subsidy value of $label differs after $setter" >&2
  exit 1
}
