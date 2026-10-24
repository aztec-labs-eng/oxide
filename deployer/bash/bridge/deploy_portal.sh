#!/bin/sh
# Deploy a bridge's Portal through its bridge factory's PortalFactory, from the factory owner key. Etherplan cannot
# send this call: the PortalFactory belongs to the bridge factory project, and a call can target only a contract
# of its own project.
set -eu

: "${L1_RPC_URL:?Set L1_RPC_URL to the L1 RPC endpoint}"
: "${PORTAL_FACTORY_ADDRESS:?Set PORTAL_FACTORY_ADDRESS to the bridge factory PortalFactory}"
: "${UNDERLYING_ADDRESS:?Set UNDERLYING_ADDRESS to the Portal underlying token}"
: "${L2_TOKEN_ADDRESS:?Set L2_TOKEN_ADDRESS to the published and locked Aztec token}"
: "${TX_AMOUNT_CAP:?Set TX_AMOUNT_CAP to the Portal transaction cap}"
: "${RATE:?Set RATE to the Portal rate}"
: "${GLOBAL_LIMIT:?Set GLOBAL_LIMIT to the Portal global limit}"
: "${LAUNCH_ALLOWANCE:?Set LAUNCH_ALLOWANCE to the Portal launch allowance}"
: "${OWNER_KEYSTORE:?Set OWNER_KEYSTORE to the PortalFactory owner keystore path}"
confirmations=${L1_CONFIRMATIONS:-1}
if ! printf '%s' "$confirmations" | grep -Eq '^[1-9][0-9]*$'; then
  echo 'L1_CONFIRMATIONS must be a positive integer' >&2
  exit 1
fi

for name in PORTAL_FACTORY_ADDRESS UNDERLYING_ADDRESS; do
  eval "value=\$$name"
  if ! printf '%s' "$value" | grep -Eq '^0x[[:xdigit:]]{40}$'; then
    echo "$name must be a 20-byte hex address" >&2
    exit 1
  fi
done
if ! printf '%s' "$L2_TOKEN_ADDRESS" | grep -Eq '^0x[[:xdigit:]]{64}$'; then
  echo 'L2_TOKEN_ADDRESS must be a 32-byte hex address' >&2
  exit 1
fi
for name in TX_AMOUNT_CAP RATE GLOBAL_LIMIT LAUNCH_ALLOWANCE; do
  eval "value=\$$name"
  if ! printf '%s' "$value" | grep -Eq '^(0|[1-9][0-9]*)$'; then
    echo "$name must be a decimal integer" >&2
    exit 1
  fi
done

caps="($TX_AMOUNT_CAP,$RATE,$GLOBAL_LIMIT,$LAUNCH_ALLOWANCE)"
signature='deployPortal(address,bytes32,(uint128,uint256,uint256,uint256))'
if [ -n "${OWNER_KEYSTORE_PASSWORD_FILE:-}" ]; then
  [ -f "$OWNER_KEYSTORE_PASSWORD_FILE" ] || {
    echo "Owner keystore password file does not exist: $OWNER_KEYSTORE_PASSWORD_FILE" >&2
    exit 1
  }
  exec cast send "$PORTAL_FACTORY_ADDRESS" "$signature" "$UNDERLYING_ADDRESS" "$L2_TOKEN_ADDRESS" "$caps" \
    --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" --password-file "$OWNER_KEYSTORE_PASSWORD_FILE" \
    --confirmations "$confirmations" --json
fi
exec cast send "$PORTAL_FACTORY_ADDRESS" "$signature" "$UNDERLYING_ADDRESS" "$L2_TOKEN_ADDRESS" "$caps" \
  --rpc-url "$L1_RPC_URL" --keystore "$OWNER_KEYSTORE" --confirmations "$confirmations" --json
