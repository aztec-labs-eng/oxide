#!/bin/sh
set -eu

: "${L1_RPC_URL:?Set L1_RPC_URL to the L1 RPC endpoint}"
: "${L1_PORTAL_ADDRESS:?Set L1_PORTAL_ADDRESS to the deployed Portal}"
: "${L2_TOKEN_ADDRESS:?Set L2_TOKEN_ADDRESS to the verified Aztec token}"
: "${OWNER_KEYSTORE:?Set OWNER_KEYSTORE to the Portal owner keystore path}"
confirmations=${L1_CONFIRMATIONS:-1}
if ! printf '%s' "$confirmations" | grep -Eq '^[1-9][0-9]*$'; then
  echo 'L1_CONFIRMATIONS must be a positive integer' >&2
  exit 1
fi

if ! printf '%s' "$L1_PORTAL_ADDRESS" | grep -Eq '^0x[[:xdigit:]]{40}$'; then
  echo 'L1_PORTAL_ADDRESS must be a 20-byte hex address' >&2
  exit 1
fi
if ! printf '%s' "$L2_TOKEN_ADDRESS" | grep -Eq '^0x[[:xdigit:]]{64}$'; then
  echo 'L2_TOKEN_ADDRESS must be a 32-byte hex address' >&2
  exit 1
fi

password_args=
if [ -n "${OWNER_KEYSTORE_PASSWORD_FILE:-}" ]; then
  [ -f "$OWNER_KEYSTORE_PASSWORD_FILE" ] || {
    echo "Owner keystore password file does not exist: $OWNER_KEYSTORE_PASSWORD_FILE" >&2
    exit 1
  }
  password_args=$OWNER_KEYSTORE_PASSWORD_FILE
fi

if [ -n "$password_args" ]; then
  exec cast send "$L1_PORTAL_ADDRESS" 'initialize(bytes32)' "$L2_TOKEN_ADDRESS" \
    --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" --password-file "$password_args" \
    --confirmations "$confirmations" --json
fi
exec cast send "$L1_PORTAL_ADDRESS" 'initialize(bytes32)' "$L2_TOKEN_ADDRESS" \
  --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" --confirmations "$confirmations" --json
