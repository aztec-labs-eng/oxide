# shellcheck shell=bash
# Shared orchestration helpers for deploying the oxide-tee enclave over SSM.
# Sourced by enclave/aws/deploy.sh (local; aws --profile oxide) and by cd-dev's
# register-enclave job (CI; OIDC role). CI-agnostic — every `aws` call inherits
# credentials + region from the environment (AWS_PROFILE / AWS_DEFAULT_REGION),
# so the same code path runs from a laptop and from the runner.
#
# Convention: functions print their result to stdout and all diagnostics to
# stderr, so a caller can capture a clean value with `x="$(oxide::fn …)"`.

_OXIDE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_OXIDE_REPO_ROOT="$(cd "${_OXIDE_LIB_DIR}/../.." && pwd)"

# Echo the id of the single running instance tagged Name=<name_tag>.
# Fails (returns 1) on zero or multiple matches.
oxide::discover_instance_id() {
  local name_tag="$1" ids
  ids="$(aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=${name_tag}" "Name=instance-state-name,Values=running" \
    --query 'Reservations[*].Instances[*].InstanceId' --output text)"
  if [ -z "$ids" ] || [ "$ids" = "None" ]; then
    echo "No running EC2 instance tagged Name=${name_tag}" >&2
    return 1
  fi
  if [ "$(echo "$ids" | wc -w)" -gt 1 ]; then
    echo "Multiple running instances tagged Name=${name_tag}: ${ids}" >&2
    return 1
  fi
  echo "$ids"
}

# Echo the public IP of an instance.
oxide::discover_public_ip() {
  local instance_id="$1"
  aws ec2 describe-instances --instance-ids "$instance_id" \
    --query 'Reservations[0].Instances[0].PublicIpAddress' --output text
}

# Ship host_stage.sh + the three checked-in unit files to <instance_id> over SSM
# and run them with the given image URIs. Echoes the host StandardOutputContent
# (which carries the ::oxide-host-deploy:: sentinel) to stdout; everything else
# to stderr. Returns 1 if the command does not reach Success.
#
#   oxide::ssm_run_host_stage INSTANCE_ID IMAGE_URI PROXY_IMAGE_URI [COMMENT]
oxide::ssm_run_host_stage() {
  local instance_id="$1" image_uri="$2" proxy_image_uri="$3" comment="${4:-oxide enclave deploy}"
  local region="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
  local units="${_OXIDE_REPO_ROOT}/enclave/systemd"
  local stage="${_OXIDE_REPO_ROOT}/enclave/aws/host_stage.sh"

  local stage_b64 enc_b64 vsock_b64 proxy_b64
  stage_b64="$(base64 -w0 "$stage")"
  enc_b64="$(base64 -w0 "${units}/oxide-tee-enclave.service")"
  vsock_b64="$(base64 -w0 "${units}/oxide-tee-vsock-bridge.service")"
  proxy_b64="$(base64 -w0 "${units}/oxide-tee-proxy.service")"

  # Wrapper the SSM agent runs: materialise host_stage.sh + the units into a
  # temp dir, then exec host_stage.sh against them. base64 keeps every payload a
  # single shell-safe token; the host decodes back to the exact source bytes.
  local wrapper
  wrapper="$(cat <<WRAP
set -euo pipefail
WORK="\$(mktemp -d)"
trap 'rm -rf "\$WORK"' EXIT
mkdir -p "\$WORK/systemd"
printf '%s' '${stage_b64}' | base64 -d > "\$WORK/host_stage.sh"
printf '%s' '${enc_b64}'   | base64 -d > "\$WORK/systemd/oxide-tee-enclave.service"
printf '%s' '${vsock_b64}' | base64 -d > "\$WORK/systemd/oxide-tee-vsock-bridge.service"
printf '%s' '${proxy_b64}' | base64 -d > "\$WORK/systemd/oxide-tee-proxy.service"
chmod +x "\$WORK/host_stage.sh"
AWS_DEFAULT_REGION='${region}' IMAGE_URI='${image_uri}' PROXY_IMAGE_URI='${proxy_image_uri}' UNITS_DIR="\$WORK/systemd" bash "\$WORK/host_stage.sh"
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

  aws ssm get-command-invocation \
    --command-id "$cmd_id" --instance-id "$instance_id" \
    --query StandardOutputContent --output text
}

# Extract the ::oxide-host-deploy:: sentinel JSON from host stdout.
oxide::parse_host_deploy() {
  local stdout="$1" line
  line="$(printf '%s\n' "$stdout" | grep -m1 '^::oxide-host-deploy::')" || {
    echo "no ::oxide-host-deploy:: sentinel in host output" >&2
    return 1
  }
  printf '%s' "${line#::oxide-host-deploy::}"
}
