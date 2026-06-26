#!/usr/bin/env bash
# Host-side staging for a plain (non-Nitro) off-chain service. Turns a pushed
# service image into a running systemd unit on an AL2023 host. Shipped to the
# host and run over SSM by deploy/env-services-stage.sh (via deploy/services/aws/lib.sh).
# Idempotent: safe to re-run on a live host.
#
# Inputs (env):
#   SVC            service name: oxide-account-service | oxide-resolver-service (required)
#   IMAGE_URI      full ECR URI of the service image                            (required)
#   UNIT_DIR       dir holding <SVC>.service                                    (required)
#   ENV_B64        base64 of the /etc/default/<SVC> body (KEY=VALUE lines)       (required)
#   AWS_DEFAULT_REGION   region for `aws ecr get-login-password`                 (required)
#   START          "true" enables+starts the unit now; "false" installs it
#                  disabled (resolver-service before its publisher env exists)   (default true)
#   HEALTH_PORT    local port to /health-gate against (skipped if START!=true)
#   HEALTH_RETRIES=60   HEALTH_INTERVAL=5
#
# The image is the full yarn-project workspace (hoisted node_modules + @oxide/*
# symlinks), so the whole tree is extracted to /opt/<SVC>; the unit's
# WorkingDirectory + nested dest path let Node resolve modules by walking up.
# resolver-service also needs noir-projects/resolver_circuit alongside it.
set -euxo pipefail

# Route operational chatter to stderr; reserve stdout for nothing (no sentinel).
exec 1>&2

: "${SVC:?SVC is required}"
: "${IMAGE_URI:?IMAGE_URI is required}"
: "${UNIT_DIR:?UNIT_DIR is required}"
: "${ENV_B64:?ENV_B64 is required}"
: "${AWS_DEFAULT_REGION:?AWS_DEFAULT_REGION is required}"
export AWS_DEFAULT_REGION

START="${START:-true}"
HEALTH_RETRIES="${HEALTH_RETRIES:-60}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-5}"

case "$SVC" in
  oxide-account-service | oxide-resolver-service) ;;
  *) echo "unknown SVC '${SVC}'" >&2; exit 1 ;;
esac
test -f "${UNIT_DIR}/${SVC}.service" || { echo "missing ${UNIT_DIR}/${SVC}.service" >&2; exit 1; }

# The service's own workspace dir inside the extracted tree.
WORKSPACE="${SVC#oxide-}" # oxide-account-service -> account-service

# ECR login (instance-profile creds) + pull.
aws ecr get-login-password \
  | sudo docker login --username AWS --password-stdin "${IMAGE_URI%%/*}"
sudo docker pull "$IMAGE_URI"

# Stop the unit before swapping the bundle so an old process isn't holding files.
sudo systemctl stop "$SVC" 2>/dev/null || true

# Extract the workspace from the image. `docker create` lays down the layered fs
# without running the entrypoint so `docker cp` can read it out.
sudo rm -rf "/opt/${SVC}"
sudo mkdir -p "/opt/${SVC}"
cid="$(sudo docker create "$IMAGE_URI")"
sudo docker cp "${cid}:/repo/yarn-project/." "/opt/${SVC}/"
# resolver-proof loads the noir circuit JSON via a path relative to its dest dir
# that resolves to /opt/noir-projects/resolver_circuit/target/resolver_circuit.json.
if [ "$SVC" = oxide-resolver-service ]; then
  sudo rm -rf /opt/noir-projects/resolver_circuit
  sudo mkdir -p /opt/noir-projects/resolver_circuit/target
  sudo docker cp "${cid}:/repo/noir-projects/resolver_circuit/target/resolver_circuit.json" \
    /opt/noir-projects/resolver_circuit/target/resolver_circuit.json
fi
sudo docker rm "$cid"

# Env file consumed by the unit. Written 0600 — it carries signer keys.
printf '%s' "$ENV_B64" | base64 -d | sudo tee "/etc/default/${SVC}" >/dev/null
sudo chmod 0600 "/etc/default/${SVC}"

# Install the checked-in unit verbatim.
sudo install -m 0644 "${UNIT_DIR}/${SVC}.service" /etc/systemd/system/
sudo systemctl daemon-reload

# resolver-service must NOT start until a version supplies its publisher block
# (OXIDE_RESOLVER_AZTEC_NODE_URL / _PUBLISHER_ADDRESS / _L2_ACCOUNT_* /
# _SPONSORED_FPC_ADDRESS). The caller passes START=false at env-bootstrap time and
# re-invokes with START=true once that env is present; the unit is installed but
# left disabled in the meantime.
if [ "$START" != true ]; then
  sudo systemctl disable "$SVC" 2>/dev/null || true
  echo "${SVC} installed but left disabled (START=${START}); re-run with START=true once its env is complete." >&2
  exit 0
fi

sudo systemctl enable "$SVC"
sudo systemctl restart "$SVC"

# Local /health gate before declaring success.
if [ -n "${HEALTH_PORT:-}" ]; then
  ok=
  for _ in $(seq 1 "$HEALTH_RETRIES"); do
    if curl -sf "http://127.0.0.1:${HEALTH_PORT}/health" | grep -q ok; then ok=1; break; fi
    sleep "$HEALTH_INTERVAL"
  done
  test -n "$ok" || { echo "${SVC} /health on :${HEALTH_PORT} never came up" >&2; exit 1; }
fi
