#!/usr/bin/env bash
# Print the private key in OWNER_KEYSTORE_JSON, unlocked with OWNER_KEYSTORE_PASSWORD.
# Only for signers that need a raw key, such as Etherplan's owner role; the caller masks it
# and keeps it inside one step.
set -euo pipefail

: "${OWNER_KEYSTORE_JSON:?OWNER_KEYSTORE_JSON is required}"
: "${OWNER_KEYSTORE_PASSWORD:?OWNER_KEYSTORE_PASSWORD is required}"

umask 077
directory=$(mktemp -d)
trap 'rm -rf -- "$directory"' EXIT
printf '%s' "$OWNER_KEYSTORE_JSON" > "$directory/owner.json"

output=$(CAST_UNSAFE_PASSWORD=$OWNER_KEYSTORE_PASSWORD \
  cast wallet decrypt-keystore --keystore-dir "$directory" owner.json 2> /dev/null) || {
  echo 'Cannot decrypt the owner keystore with its password' >&2
  exit 1
}
[[ $output =~ (0x[0-9a-fA-F]{64}) ]] || { echo 'The owner keystore did not yield a private key' >&2; exit 1; }
printf '%s\n' "${BASH_REMATCH[1]}"
