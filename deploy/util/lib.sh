# shellcheck shell=bash

_OXIDE_REMOTE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../install/remote" && pwd)"

oxide::log() { echo "$*" >&2; }
oxide::die() { echo "ERROR: $*" >&2; exit 1; }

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

oxide::ecr_login() {
  aws ecr get-login-password | docker login --username AWS --password-stdin "${1%%/*}"
}

oxide::ecr_tag_exists() {
  aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" >/dev/null 2>&1
}

: "${OXIDE_IMAGE_PLATFORM:=linux/amd64}"

oxide::require_packages_token() {
  [ -n "${GITHUB_PACKAGES_TOKEN:-}" ] && return 0
  command -v gh >/dev/null 2>&1 || oxide::die "GITHUB_PACKAGES_TOKEN is unset and gh is not on PATH. Export a PAT with read:packages."
  GITHUB_PACKAGES_TOKEN="$(gh auth token 2>/dev/null)" || true
  [ -n "$GITHUB_PACKAGES_TOKEN" ] || oxide::die "GITHUB_PACKAGES_TOKEN is unset and \`gh auth token\` returned nothing. Export a PAT with read:packages."
  export GITHUB_PACKAGES_TOKEN
}

oxide::build_and_push() {
  local dockerfile="$1" repo_uri="$2" tag="$3" context="$4"
  local image_uri="${repo_uri}:${tag}"

  if oxide::ecr_tag_exists "${repo_uri##*/}" "$tag"; then
    oxide::log "  ${repo_uri##*/} ${tag} already in ECR; skipping build + push."
    return 0
  fi
  oxide::log "== Build $(basename "$(dirname "$dockerfile")") image =="
  oxide::require_packages_token
  docker build --platform "$OXIDE_IMAGE_PLATFORM" --provenance=false --sbom=false \
    --secret "id=github_packages_token,env=GITHUB_PACKAGES_TOKEN" \
    --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}" -f "$dockerfile" -t "$image_uri" "$context"
  oxide::log "== Push ${image_uri} =="
  oxide::with_retry oxide::ecr_login "$repo_uri"
  oxide::with_retry docker push "$image_uri"
}

oxide::wait_host_provisioned() {
  local id="$1"
  shift
  local cmd status probes
  probes="$(printf ',"command -v %s"' "$@")"
  cmd="$(aws ssm send-command --instance-ids "$id" \
    --document-name AWS-RunShellScript --timeout-seconds 600 \
    --parameters "commands=[\"cloud-init status --wait >/dev/null 2>&1 || true\"${probes}]" \
    --query Command.CommandId --output text)"
  for _ in $(seq 1 60); do
    status="$(aws ssm get-command-invocation --command-id "$cmd" --instance-id "$id" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) return 0 ;;
      Failed | TimedOut | Cancelled) return 1 ;;
    esac
    sleep 10
  done
  return 1
}

oxide::b64_oneline() {
  base64 | tr -d '\n'
}

oxide::svc_ssm_run_host_stage() {
  local instance_id="$1" svc="$2" image_uri="$3" env_body="$4" start="$5" health_port="$6"
  local comment="${7:-oxide service deploy}"
  local region="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
  local units="${_OXIDE_REMOTE_DIR}"
  local stage="${_OXIDE_REMOTE_DIR}/host-setup.sh"

  local stage_b64 unit_b64 env_b64
  stage_b64="$(oxide::b64_oneline <"$stage")"
  unit_b64="$(oxide::b64_oneline <"${units}/${svc}.service")"
  env_b64="$(printf '%s' "$env_body" | oxide::b64_oneline)"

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
