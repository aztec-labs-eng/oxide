#!/bin/sh
# Enclave entry. Sets up loopback, bridges VSOCK→TCP loopback for inbound RPC,
# then execs the Node enclave app. No outbound network — the signer is pure.
set -eu

# Loopback (Nitro Enclaves don't have it by default). Without lo up, the inbound socat
# can't reach the Node app on 127.0.0.1:$TCP_PORT and bytes silently disappear, so guard
# against the toolchain being missing with a loud abort rather than silent breakage.
if ! command -v ip >/dev/null 2>&1; then
    echo "[start.sh] FATAL: 'ip' missing from image; install iproute2 in the Dockerfile." >&2
    exit 1
fi
ip addr add 127.0.0.1/8 dev lo
ip link set lo up

VSOCK_PORT="${OXIDE_TEE_VSOCK_LISTEN_PORT:-5000}"
TCP_PORT="${OXIDE_TEE_LISTEN_PORT:-5001}"

# Bridge: anyone connecting to VSOCK port $VSOCK_PORT is forwarded to 127.0.0.1:$TCP_PORT,
# where the Node app listens. `fork` allows multiple connections.
socat "VSOCK-LISTEN:${VSOCK_PORT},fork,reuseaddr" "TCP:127.0.0.1:${TCP_PORT}" &

exec node /app/yarn-project/tee-enclave/dest/main.js
