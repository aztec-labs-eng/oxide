#!/usr/bin/env bash
set -euo pipefail

exec 1>&2

: "${SVC:?SVC is required}"
: "${IMAGE_URI:?IMAGE_URI is required}"
: "${UNIT_DIR:?UNIT_DIR is required}"
: "${ENV_PARAM:?ENV_PARAM is required}"
: "${AWS_DEFAULT_REGION:?AWS_DEFAULT_REGION is required}"
export AWS_DEFAULT_REGION

START="${START:-true}"
HEALTH_RETRIES="${HEALTH_RETRIES:-60}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-5}"

case "$SVC" in
  oxide-account-service | oxide-resolver-watcher | oxide-relayer) ;;
  *) echo "unknown SVC '${SVC}'" >&2; exit 1 ;;
esac
test -f "${UNIT_DIR}/${SVC}.service" || { echo "missing ${UNIT_DIR}/${SVC}.service" >&2; exit 1; }

# The env body travels as a short-lived SecureString the deploy deletes right after this command, so
# read it exactly once, up front — a re-run of this script alone cannot re-fetch it.
ENV_CONTENT="$(aws ssm get-parameter --name "$ENV_PARAM" --with-decryption \
  --query Parameter.Value --output text)"
[ -n "$ENV_CONTENT" ] || { echo "empty env body at ${ENV_PARAM}" >&2; exit 1; }

aws ecr get-login-password \
  | sudo docker login --username AWS --password-stdin "${IMAGE_URI%%/*}"
sudo docker pull "$IMAGE_URI"

sudo systemctl stop "$SVC" 2>/dev/null || true
sudo docker rm -f "$SVC" 2>/dev/null || true

printf '%s' "$ENV_CONTENT" | sudo tee "/etc/default/${SVC}" >/dev/null
sudo chmod 0600 "/etc/default/${SVC}"

RUN_ENV="/etc/default/${SVC}.run"
{
  echo "IMAGE_URI=${IMAGE_URI}"
  echo "HTTP_PORT=${HEALTH_PORT:-}"
} | sudo tee "$RUN_ENV" >/dev/null

if [ "$SVC" = oxide-resolver-watcher ]; then
  DATA_DIR="$(sed -n 's/^OXIDE_RESOLVER_DATA_DIR=//p' <<<"$ENV_CONTENT" | head -1)"
  DATA_DIR="${DATA_DIR:-/var/lib/${SVC}}"
  sudo mkdir -p "$DATA_DIR"
  echo "DATA_DIR=${DATA_DIR}" | sudo tee -a "$RUN_ENV" >/dev/null
fi
if [ "$SVC" = oxide-relayer ]; then
  STATE_PATH="$(sed -n 's/^OXIDE_RELAYER_STATE_PATH=//p' <<<"$ENV_CONTENT" | head -1)"
  if [ -z "$STATE_PATH" ]; then
    STATE_PATH="$(sed -n 's/^OXIDE_RELAYER_SQLITE_PATH=//p' <<<"$ENV_CONTENT" | head -1)"
  fi
  STATE_PATH="${STATE_PATH:-/var/lib/oxide-relayer/oxide-relayer.sqlite3}"
  DATA_DIR="$(dirname "$STATE_PATH")"
  sudo mkdir -p "$DATA_DIR"
  echo "DATA_DIR=${DATA_DIR}" | sudo tee -a "$RUN_ENV" >/dev/null
fi

LOG_GROUP="$(sed -n 's/^OXIDE_HOST_LOG_GROUP=//p' <<<"$ENV_CONTENT" | head -1)"
LOG_STREAM="$(sed -n 's/^OXIDE_HOST_LOG_STREAM=//p' <<<"$ENV_CONTENT" | head -1)"
if [ -n "$LOG_GROUP" ]; then
  echo "LOG_OPTS=--log-driver=awslogs --log-opt awslogs-group=${LOG_GROUP} --log-opt awslogs-stream=${LOG_STREAM:-${SVC}} --log-opt awslogs-region=${AWS_DEFAULT_REGION} --log-opt awslogs-create-group=true --log-opt mode=non-blocking --log-opt max-buffer-size=25m" \
    | sudo tee -a "$RUN_ENV" >/dev/null
fi
sudo chmod 0644 "$RUN_ENV"

sudo install -m 0644 "${UNIT_DIR}/${SVC}.service" /etc/systemd/system/
sudo systemctl daemon-reload

if [ "$START" != true ]; then
  sudo systemctl disable "$SVC" 2>/dev/null || true
  echo "${SVC} installed but left disabled (START=${START}); re-run with START=true once its env is complete." >&2
  exit 0
fi

sudo systemctl enable "$SVC"
sudo systemctl restart "$SVC"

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
