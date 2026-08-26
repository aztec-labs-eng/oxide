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

oxide::sha256_12() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -c1-12
}

# The commit-keyed image-tag fragment. ECR tags are immutable and pushes are skipped when the tag
# exists, so a dirty tree must not reuse the clean commit's tag — it gets a content-hash suffix.
oxide::git_build_tag() {
  local root="$1" short
  short="$(git -C "$root" rev-parse --short HEAD)"
  if [ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ]; then
    printf '%s' "$short"
    return
  fi
  printf '%s-dirty-%s' "$short" "$(
    {
      git -C "$root" rev-parse HEAD
      git -C "$root" status --porcelain --untracked-files=no
      git -C "$root" diff HEAD
    } | oxide::sha256_12
  )"
}

: "${OXIDE_IMAGE_PLATFORM:=linux/amd64}"

oxide::require_packages_token() {
  if [ -z "${GITHUB_PACKAGES_TOKEN:-}" ]; then
    command -v gh >/dev/null 2>&1 || oxide::die "GITHUB_PACKAGES_TOKEN is unset and gh is not on PATH. Export a PAT with read:packages."
    GITHUB_PACKAGES_TOKEN="$(gh auth token 2>/dev/null)" || true
  fi
  [ -n "${GITHUB_PACKAGES_TOKEN:-}" ] \
    || oxide::die "GITHUB_PACKAGES_TOKEN is unset and \`gh auth token\` returned nothing. Export a PAT with read:packages."
  export GITHUB_PACKAGES_TOKEN
  oxide::validate_packages_token
}

oxide::validate_packages_token() {
  command -v curl >/dev/null 2>&1 || oxide::die "curl is required for the GitHub Packages credential preflight."
  command -v jq >/dev/null 2>&1 || oxide::die "jq is required for the GitHub Packages credential preflight."
  local work user_status package_status login scopes
  work="$(mktemp -d)"

  user_status="$(curl -sS \
    -D "$work/user.headers" \
    -o "$work/user.json" \
    -w '%{http_code}' \
    -H "Authorization: Bearer ${GITHUB_PACKAGES_TOKEN}" \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    https://api.github.com/user)" || {
      rm -rf "$work"
      oxide::die "GitHub credential preflight could not reach api.github.com."
    }
  if [ "$user_status" = 401 ]; then
    rm -rf "$work"
    oxide::die "GITHUB_PACKAGES_TOKEN is invalid or expired."
  fi
  if [ "$user_status" != 200 ]; then
    rm -rf "$work"
    oxide::die "GitHub credential preflight returned HTTP ${user_status} for the authenticated user."
  fi
  login="$(jq -r '.login // empty' "$work/user.json")"
  [ -n "$login" ] || {
    rm -rf "$work"
    oxide::die "GitHub credential preflight returned no authenticated login."
  }
  scopes="$(awk -F ': ' 'tolower($1) == "x-oauth-scopes" { print tolower($2) }' "$work/user.headers" | tr -d '\r')"

  package_status="$(curl -sS \
    -D "$work/package.headers" \
    -o "$work/package.body" \
    -w '%{http_code}' \
    -H "Authorization: Bearer ${GITHUB_PACKAGES_TOKEN}" \
    -H 'Accept: application/vnd.npm.install-v1+json' \
    'https://npm.pkg.github.com/@aztec-labs-eng%2Fkms-signer')" || {
      rm -rf "$work"
      oxide::die "GitHub credential preflight could not reach npm.pkg.github.com."
    }
  if [ "$package_status" = 200 ]; then
    oxide::log "GitHub Packages credential ok (${login})."
    rm -rf "$work"
    return 0
  fi
  if grep -Eiq '^x-github-sso:.*required|saml|single sign-on' "$work/package.headers" "$work/package.body"; then
    rm -rf "$work"
    oxide::die "GITHUB_PACKAGES_TOKEN is valid but lacks aztec-labs-eng SSO authorization. Authorize it, then retry."
  fi
  if [ -n "$scopes" ] && ! [[ ",$scopes," =~ ,[[:space:]]*read:packages[[:space:]]*, ]]; then
    rm -rf "$work"
    oxide::die "GITHUB_PACKAGES_TOKEN is valid but lacks read:packages."
  fi
  rm -rf "$work"
  oxide::die "GITHUB_PACKAGES_TOKEN cannot read @aztec-labs-eng/kms-signer (HTTP ${package_status}); check read:packages and organization SSO authorization."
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

  # The env body carries signing keys and store URLs, and SSM retains command content for anyone with
  # ssm:GetCommandInvocation — so it travels through a short-lived SecureString the host reads with its
  # own role, deleted again as soon as the stage finishes.
  [ -n "${OXIDE_STAGE_PARAM_PREFIX:-}" ] \
    || oxide::die "svc_ssm_run_host_stage: OXIDE_STAGE_PARAM_PREFIX is unset (the install script sets it)."
  local env_param="${OXIDE_STAGE_PARAM_PREFIX}/${svc}"
  local env_file
  env_file="$(mktemp)"
  printf '%s' "$env_body" >"$env_file"
  aws ssm put-parameter --name "$env_param" --type SecureString --overwrite \
    --value "file://${env_file}" >/dev/null
  rm -f "$env_file"

  local stage_b64 unit_b64
  stage_b64="$(oxide::b64_oneline <"$stage")"
  unit_b64="$(oxide::b64_oneline <"${units}/${svc}.service")"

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
  ENV_PARAM='${env_param}' START='${start}' HEALTH_PORT='${health_port}' bash "\$WORK/host_stage.sh"
WRAP
)"

  local rc=0
  oxide::ssm_run_shell "$instance_id" "$wrapper" "$comment" || rc=1
  aws ssm delete-parameter --name "$env_param" >/dev/null 2>&1 || true
  return "$rc"
}

oxide::ssm_run_shell() {
  local instance_id="$1" wrapper="$2" comment="$3"

  local params cmd_id
  # AWS-RunShellScript launches command entries with /bin/sh. Invoke Bash explicitly because every
  # shipped wrapper uses pipefail and Bash syntax; Ubuntu's /bin/sh is dash and rejects pipefail.
  params="$(jq -n --arg c "$wrapper" '{commands:[("bash -c " + ($c | @sh))]}')"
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
      Success) return 0 ;;
      Failed | Cancelled | TimedOut)
        echo "SSM command $cmd_id status=$status" >&2
        aws ssm get-command-invocation --command-id "$cmd_id" --instance-id "$instance_id" \
          --query StandardErrorContent --output text >&2 || true
        return 1
        ;;
    esac
    sleep 10
  done
  echo "SSM command $cmd_id did not reach Success (last=$status)" >&2
  return 1
}
