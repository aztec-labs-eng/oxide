#!/bin/sh
# Enclave entry. Sets up loopback, bridges VSOCK→TCP loopback for inbound RPC,
# then execs the Node enclave app. No outbound network — the signer is pure.
set -eu

# Loopback (Nitro Enclaves don't have it by default).
ip addr add 127.0.0.1/8 dev lo 2>/dev/null || true
ip link set lo up 2>/dev/null || true

VSOCK_PORT="${OXIDE_TEE_VSOCK_LISTEN_PORT:-5000}"
TCP_PORT="${OXIDE_TEE_LISTEN_PORT:-5001}"

# Bridge: anyone connecting to VSOCK port $VSOCK_PORT is forwarded to 127.0.0.1:$TCP_PORT,
# where the Node app listens. `fork` allows multiple connections.
socat "VSOCK-LISTEN:${VSOCK_PORT},fork,reuseaddr" "TCP:127.0.0.1:${TCP_PORT}" &

exec node /app/yarn-project/tee-enclave/dest/main.js
