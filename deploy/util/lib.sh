# shellcheck shell=bash
# Shared orchestration helpers for deploying the off-chain services over SSM.
# Sourced by deploy/build/repo.sh and the deploy/install/ host scripts. CI-agnostic — every `aws` call
# inherits credentials + region from the environment (AWS_PROFILE /
# AWS_DEFAULT_REGION), so the same code path runs from a laptop and from the
# deploy workflow runner.
#
# Convention: functions print their result to stdout and all diagnostics to
# stderr, so a caller can capture a clean value with `x="$(oxide::fn …)"`.

# The payload this ships to a host: deploy/install/remote/, resolved from this file rather than the
# caller, so a builder and an installer both find it.
_OXIDE_REMOTE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../install/remote" && pwd)"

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

# Every host and function that runs one of our images is x86_64: the resolver's service host and the
# TEE fleet are t3/c5, and both container-image Lambdas take AWS's x86_64 default. A build on an
# arm64 laptop is therefore wrong, and wrong in the worst way — it pushes and applies without
# complaint, then fails as `exec format error` inside systemd on the host.
#
#   OXIDE_IMAGE_PLATFORM overrides it, for the day something genuinely runs on Graviton.
: "${OXIDE_IMAGE_PLATFORM:=linux/amd64}"

# Every image runs `yarn install --immutable`, and the workspace resolves @aztec-labs-eng/kms-signer
# from GitHub Packages. It reaches the build as a BuildKit secret, never an ARG — an ARG would be
# readable in `docker history`.
oxide::require_packages_token() {
  [ -n "${GITHUB_PACKAGES_TOKEN:-}" ] && return 0
  command -v gh >/dev/null 2>&1 || oxide::die "GITHUB_PACKAGES_TOKEN is unset and gh is not on PATH. Export a PAT with read:packages."
  GITHUB_PACKAGES_TOKEN="$(gh auth token 2>/dev/null)" || true
  [ -n "$GITHUB_PACKAGES_TOKEN" ] || oxide::die "GITHUB_PACKAGES_TOKEN is unset and \`gh auth token\` returned nothing. Export a PAT with read:packages."
  export GITHUB_PACKAGES_TOKEN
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
  oxide::require_packages_token
  # --provenance/--sbom false: BuildKit attaches an attestation by default, and an attestation forces
  # the result into an OCI *index* (a manifest list) rather than a plain single-platform manifest.
  # Lambda refuses an index outright — "The image manifest, config or layer media type ... is not
  # supported" — and it is the same shape a Nitro EIF build wants. Nothing here is multi-platform, so
  # the index buys nothing.
  docker build --platform "$OXIDE_IMAGE_PLATFORM" --provenance=false --sbom=false \
    --secret "id=github_packages_token,env=GITHUB_PACKAGES_TOKEN" \
    --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}" -f "$dockerfile" -t "$image_uri" "$context"
  oxide::log "== Push ${image_uri} =="
  oxide::with_retry oxide::ecr_login "$repo_uri"
  oxide::with_retry docker push "$image_uri"
}

# Wait for a host's launch-template user-data to finish: cloud-init, then every binary named. A host
# Terraform created on this run is exactly the case that needs it — otherwise the first stage hits
# "docker: not found".
#
#   oxide::wait_host_provisioned INSTANCE_ID BINARY...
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

# Base64 one line, from stdin. BSD base64 rejects `-w0` and a file argument, so read stdin and strip
# GNU's 76-column wrapping instead.
oxide::b64_oneline() {
  base64 | tr -d '\n'
}

# Ship host_stage.sh + the service's unit file to <instance_id> over SSM and run
# them. The env body (KEY=VALUE lines for /etc/default/<svc>) and unit file are
# base64-encoded so signer keys never appear in argv/process listings and every
# payload stays a single shell-safe token. Returns 1 if the command does not
# reach Success.
#
#   oxide::svc_ssm_run_host_stage INSTANCE_ID SVC IMAGE_URI ENV_BODY START HEALTH_PORT [COMMENT]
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
