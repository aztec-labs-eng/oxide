#!/usr/bin/env bash
# Host-side staging for a plain (non-Nitro) off-chain service. Pulls the pushed
# service image and runs it as a Docker container under a systemd unit on an
# AL2023 host. Shipped to the host and run over SSM by deploy/deployment-env-services-stage.sh
# or deploy/relayer-stage.sh (via deploy/services/aws/lib.sh). Idempotent: safe to
# re-run on a live host.
#
# The image is RUN as a container, not extracted and run with the host's node:
# each service then keeps its image's own glibc + native addons. @aztec/bb.js's
# native module is compiled against the image's (newer) glibc and fails to dlopen
# against the host's older one, so the resolver service only works containerized.
#
# Inputs (env):
#   SVC            oxide-account-service | oxide-resolver-service | oxide-relayer (required)
#   IMAGE_URI      full ECR URI of the service image                            (required)
#   UNIT_DIR       dir holding <SVC>.service                                    (required)
#   ENV_B64        base64 of the /etc/default/<SVC> body (KEY=VALUE lines)       (required)
#   AWS_DEFAULT_REGION   region for `aws ecr get-login-password`                 (required)
#   START          "true" enables+starts the unit now; "false" installs disabled (default true)
#   HEALTH_PORT    local port to /health-gate against + publish (skipped if START!=true)
#   HEALTH_RETRIES=60   HEALTH_INTERVAL=5
set -euo pipefail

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
  oxide-account-service | oxide-resolver-service | oxide-relayer) ;;
  *) echo "unknown SVC '${SVC}'" >&2; exit 1 ;;
esac
test -f "${UNIT_DIR}/${SVC}.service" || { echo "missing ${UNIT_DIR}/${SVC}.service" >&2; exit 1; }

# ECR login (instance-profile creds) + pull. Pulling here, not in the unit, means a
# later systemd restart reuses the local image without needing fresh ECR auth.
aws ecr get-login-password \
  | sudo docker login --username AWS --password-stdin "${IMAGE_URI%%/*}"
sudo docker pull "$IMAGE_URI"

# Stop the running unit + clear any stale container before swapping the image.
sudo systemctl stop "$SVC" 2>/dev/null || true
sudo docker rm -f "$SVC" 2>/dev/null || true

# App env — passed into the container via --env-file. 0600: it carries signer keys.
printf '%s' "$ENV_B64" | base64 -d | sudo tee "/etc/default/${SVC}" >/dev/null
sudo chmod 0600 "/etc/default/${SVC}"

# Run config the unit reads for its `docker run` line: image + published port, plus
# the data dir for resolver-service. Not secret.
RUN_ENV="/etc/default/${SVC}.run"
{
  echo "IMAGE_URI=${IMAGE_URI}"
  echo "HTTP_PORT=${HEALTH_PORT:-}"
} | sudo tee "$RUN_ENV" >/dev/null

# The resolver keeps its L1 transfer cache on a host dir bind-mounted into the
# container, so it survives restarts/redeploys. Read the path from the app env,
# create it, and expose it to the unit.
if [ "$SVC" = oxide-resolver-service ]; then
  DATA_DIR="$(base64 -d <<<"$ENV_B64" | sed -n 's/^OXIDE_RESOLVER_DATA_DIR=//p' | head -1)"
  DATA_DIR="${DATA_DIR:-/var/lib/${SVC}}"
  sudo mkdir -p "$DATA_DIR"
  echo "DATA_DIR=${DATA_DIR}" | sudo tee -a "$RUN_ENV" >/dev/null
fi
if [ "$SVC" = oxide-relayer ]; then
  STATE_PATH="$(base64 -d <<<"$ENV_B64" | sed -n 's/^OXIDE_RELAYER_STATE_PATH=//p' | head -1)"
  if [ -z "$STATE_PATH" ]; then
    STATE_PATH="$(base64 -d <<<"$ENV_B64" | sed -n 's/^OXIDE_RELAYER_SQLITE_PATH=//p' | head -1)"
  fi
  # A plain assignment: `{portal}` inside a `${VAR:-default}` ends the expansion at its first `}`.
  [ -n "$STATE_PATH" ] || STATE_PATH='/var/lib/oxide-relayer/oxide-relayer-{portal}.sqlite3'
  DATA_DIR="$(dirname "$STATE_PATH")"
  sudo mkdir -p "$DATA_DIR"
  # Never delete relayer state here. The app expands {portal} to one database per deployment, which preserves
  # historical cursors, retry counts, in-flight transactions, and tombstones across restarts.
  echo "DATA_DIR=${DATA_DIR}" | sudo tee -a "$RUN_ENV" >/dev/null
fi

# Container log shipping.
LOG_GROUP="$(base64 -d <<<"$ENV_B64" | sed -n 's/^OXIDE_HOST_LOG_GROUP=//p' | head -1)"
LOG_STREAM="$(base64 -d <<<"$ENV_B64" | sed -n 's/^OXIDE_HOST_LOG_STREAM=//p' | head -1)"
if [ -n "$LOG_GROUP" ]; then
  echo "LOG_OPTS=--log-driver=awslogs --log-opt awslogs-group=${LOG_GROUP} --log-opt awslogs-stream=${LOG_STREAM:-${SVC}} --log-opt awslogs-region=${AWS_DEFAULT_REGION} --log-opt awslogs-create-group=true --log-opt mode=non-blocking --log-opt max-buffer-size=25m" \
    | sudo tee -a "$RUN_ENV" >/dev/null
fi
sudo chmod 0644 "$RUN_ENV"

# Install the checked-in unit verbatim.
sudo install -m 0644 "${UNIT_DIR}/${SVC}.service" /etc/systemd/system/

# oxide-resolver-service supersedes oxide-resolver-watcher. A reused host keeps the old unit enabled, and it
# clashes over nothing the new one takes (its own container name, port and data dir), so both watcher loops
# would broadcast the same funded SIPAs against the shared store. Runs before the START gate below, because
# that gate exits early and the old unit must not outlive this stage on either path.
if [ "$SVC" = oxide-resolver-service ]; then
  sudo systemctl disable --now oxide-resolver-watcher 2>/dev/null || true
  sudo docker rm -f oxide-resolver-watcher 2>/dev/null || true
  sudo rm -f /etc/systemd/system/oxide-resolver-watcher.service \
    /etc/default/oxide-resolver-watcher /etc/default/oxide-resolver-watcher.run
fi

sudo systemctl daemon-reload

# resolver-service and relayer must NOT start until a version supplies their
# version-specific env. The caller passes START=false at env-bootstrap time and
# re-invokes with START=true once that deployment env is present; the unit is installed but
# left disabled in the meantime.
if [ "$START" != true ]; then
  sudo systemctl disable "$SVC" 2>/dev/null || true
  echo "${SVC} installed but left disabled (START=${START}); re-run with START=true once its env is complete." >&2
  exit 0
fi

sudo systemctl enable "$SVC"
sudo systemctl restart "$SVC"

# Local /health gate before declaring success. The container must be up in its own right, not merely reachable:
# services share this host, so another container holding the port would otherwise answer for a unit that never
# started (a bind clash reads as success, since `systemctl restart` returns 0 for a Type=simple unit that then
# crash-loops).
if [ -n "${HEALTH_PORT:-}" ]; then
  ok=
  for _ in $(seq 1 "$HEALTH_RETRIES"); do
    if [ "$(sudo docker inspect -f '{{.State.Running}}' "$SVC" 2>/dev/null)" = true ] \
      && curl -sf "http://127.0.0.1:${HEALTH_PORT}/health" | grep -q ok; then
      ok=1
      break
    fi
    sleep "$HEALTH_INTERVAL"
  done
  if [ -z "$ok" ]; then
    echo "${SVC} did not come up healthy on :${HEALTH_PORT}" >&2
    sudo systemctl status "$SVC" --no-pager -l 2>&1 | tail -20 >&2 || true
    sudo docker logs --tail 50 "$SVC" 2>&1 >&2 || true
    exit 1
  fi
fi
