# shellcheck shell=bash
# Shared orchestration helpers for deploying the off-chain services over SSM.
# Sourced by deploy/deployment-env-services-stage.sh and deploy/relayer-stage.sh. CI-agnostic — every `aws` call
# inherits credentials + region from the environment (AWS_PROFILE /
# AWS_DEFAULT_REGION), so the same code path runs from a laptop and from the
# deploy workflow runner.
#
# Convention: functions print their result to stdout and all diagnostics to
# stderr, so a caller can capture a clean value with `x="$(oxide::fn …)"`.

_OXIDE_SVC_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

oxide::log() { echo "$*" >&2; }
oxide::die() { echo "ERROR: $*" >&2; exit 1; }

# Run a command, retrying on failure with bounded backoff. ECR login + pushes traverse the network,
# so a transient blip is retried rather than aborting.
oxide::with_retry() {
  local -r delays=(5 15 45)
  local -r attempts=$((${#delays[@]} + 1))
  local n=1
  while true; do
    if "$@"; then return 0; fi
    if [ "$n" -ge "$attempts" ]; then
      oxide::log "  command failed after ${attempts} attempts: $*"
      return 1
    fi
    local delay="${delays[$((n - 1))]}"
    oxide::log "  attempt ${n}/${attempts} failed: $* — retrying in ${delay}s"
    sleep "$delay"
    n=$((n + 1))
  done
}

#   oxide::ecr_login REGISTRY_OR_IMAGE_URI
oxide::ecr_login() {
  aws ecr get-login-password | docker login --username AWS --password-stdin "${1%%/*}"
}

#   oxide::ecr_tag_exists REPO_NAME TAG
oxide::ecr_tag_exists() {
  aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" >/dev/null 2>&1
}

# Build a service image and push it under one immutable tag, skipping both when the tag is already in
# ECR (the build is deterministic, so same commit ⇒ same tag ⇒ same image).
#
#   oxide::build_and_push DOCKERFILE REPO_URI TAG BUILD_CONTEXT
oxide::build_and_push() {
  local dockerfile="$1" repo_uri="$2" tag="$3" context="$4"
  local image_uri="${repo_uri}:${tag}"

  if oxide::ecr_tag_exists "${repo_uri##*/}" "$tag"; then
    oxide::log "  ${repo_uri##*/} ${tag} already in ECR; skipping build + push."
    return 0
  fi
  oxide::log "== Build $(basename "$(dirname "$dockerfile")") image =="
  # The runtime images pin native binaries (bb, acvm) to amd64; an arm64 build host must still produce an amd64
  # image, not a host-native one it cannot run.
  docker build --platform linux/amd64 --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}" -f "$dockerfile" -t "$image_uri" "$context"
  oxide::log "== Push ${image_uri} =="
  oxide::with_retry oxide::ecr_login "$repo_uri"
  oxide::with_retry docker push "$image_uri"
}

# Ship host_stage.sh + the service's unit file to <instance_id> over SSM and run
# them. The deployment env body (KEY=VALUE lines for /etc/default/<svc>) and unit file are
# base64-encoded so signer keys never appear in argv/process listings and every
# payload stays a single shell-safe token. Returns 1 if the command does not
# reach Success.
#
#   oxide::svc_ssm_run_host_stage INSTANCE_ID SVC IMAGE_URI ENV_BODY START HEALTH_PORT [COMMENT]
oxide::svc_ssm_run_host_stage() {
  local instance_id="$1" svc="$2" image_uri="$3" env_body="$4" start="$5" health_port="$6"
  local comment="${7:-oxide service deploy}"
  local region="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
  local units="${_OXIDE_SVC_LIB_DIR}/../systemd"
  local stage="${_OXIDE_SVC_LIB_DIR}/host_stage.sh"

  # `tr -d '\n'` rather than `base64 -w0`: BSD base64 (macOS) has no -w, and a laptop run
  # must produce the same single-token payload as a GNU-coreutils CI runner.
  local stage_b64 unit_b64 env_b64
  stage_b64="$(base64 < "$stage" | tr -d '\n')"
  unit_b64="$(base64 < "${units}/${svc}.service" | tr -d '\n')"
  env_b64="$(printf '%s' "$env_body" | base64 | tr -d '\n')"

  # Wrapper the SSM agent runs: materialise host_stage.sh + the unit into a temp
  # dir, then exec host_stage.sh against them. The env body rides in as ENV_B64 so
  # host_stage decodes it into /etc/default/<svc> without it touching argv.
  local wrapper
  wrapper="$(cat <<WRAP
set -euo pipefail
WORK="\$(mktemp -d)"
trap 'rm -rf "\$WORK"' EXIT
mkdir -p "\$WORK/systemd"
printf '%s' '${stage_b64}' | base64 -d > "\$WORK/host_stage.sh"
printf '%s' '${unit_b64}'  | base64 -d > "\$WORK/systemd/${svc}.service"
chmod +x "\$WORK/host_stage.sh"
AWS_DEFAULT_REGION='${region}' SVC='${svc}' IMAGE_URI='${image_uri}' UNIT_DIR="\$WORK/systemd" \
  ENV_B64='${env_b64}' START='${start}' HEALTH_PORT='${health_port}' bash "\$WORK/host_stage.sh"
WRAP
)"

  local params cmd_id
  params="$(jq -n --arg c "$wrapper" '{commands:[$c]}')"
  cmd_id="$(aws ssm send-command \
    --document-name AWS-RunShellScript \
    --instance-ids "$instance_id" \
    --comment "$comment" \
    --cloud-watch-output-config CloudWatchOutputEnabled=true \
    --timeout-seconds 1800 \
    --parameters "$params" \
    --query Command.CommandId --output text)"
  echo "SSM command-id: $cmd_id" >&2

  # SSM has no wait-forever verb; poll so partial progress is visible and a
  # timeout surfaces as a specific error.
  local status="Pending"
  for _ in $(seq 1 240); do
    status="$(aws ssm get-command-invocation \
      --command-id "$cmd_id" --instance-id "$instance_id" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) break ;;
      Failed | Cancelled | TimedOut)
        echo "SSM command $cmd_id status=$status" >&2
        aws ssm get-command-invocation --command-id "$cmd_id" --instance-id "$instance_id" \
          --query StandardErrorContent --output text >&2 || true
        return 1
        ;;
    esac
    sleep 10
  done
  if [ "$status" != "Success" ]; then
    echo "SSM command $cmd_id did not reach Success (last=$status)" >&2
    return 1
  fi
}
