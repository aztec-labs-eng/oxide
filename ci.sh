#!/usr/bin/env bash
# Launch the Oxide CI suite on a CI3 worker.
set -euo pipefail
set +x
cd -P "$(dirname "$0")"

[ "$#" -eq 0 ] || exit 1
: "${CI3_AWS_ROLE_ARN:?Set the dedicated CI3 role}"
: "${CI3_INSTANCE_PROFILE_NAME:?Set the CI3 instance profile}"
: "${CI3_SECURITY_GROUP_ID:?Set the CI3 security group}"
if ! [[ "${CI_LOGS_S3_LOCATION:-}" =~ ^s3://[a-z0-9.-]+/[a-zA-Z0-9/_-]+$ ]]; then
  echo "Set CI_LOGS_S3_LOCATION to the CI3 log prefix." >&2
  exit 1
fi
case "${GITHUB_EVENT_NAME:-}" in
  pull_request)
    case "${GITHUB_BASE_REF:-}" in
      main|next|loom/want-oxide-start-using) ;;
      *) exit 1 ;;
    esac
    [[ "${PR_NUMBER:-}" =~ ^[1-9][0-9]*$ ]] || exit 1
    export REF_NAME="pr-$PR_NUMBER" PR_BASE_REF="$GITHUB_BASE_REF"
    mode=ci-fast
    ;;
  push|workflow_dispatch)
    [ "${GITHUB_REF_PROTECTED:-}" = true ] || exit 1
    case "${GITHUB_REF:-}" in
      refs/heads/main|refs/heads/next) ;;
      *) exit 1 ;;
    esac
    export REF_NAME="${GITHUB_REF#refs/heads/}"
    mode=ci-full
    ;;
  *) exit 1 ;;
esac
: "${GITHUB_TOKEN:?The workflow must provide its contents-read token}"
if [ "${NO_CACHE:-0}" = 1 ] || [ -z "${CI3_CACHE_BUCKET:-}" ]; then
  # Use CI3's default to skip private bucket validation when caching is off.
  export NO_CACHE=1 CI3_CACHE_BUCKET=aztec-ci-artifacts
elif [ "$CI3_CACHE_BUCKET" = aztec-ci-artifacts ] ||
  ! [[ "$CI3_CACHE_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]]; then
  echo "Set CI3_CACHE_BUCKET to a private CI bucket name." >&2
  exit 1
fi
export CI=1 NO_TERMINATE=0
export ARCH=amd64 CPUS=32,64 AWS_SHUTDOWN_TIME_FAST=110 AWS_SHUTDOWN_TIME_FULL=110 SSM_POLL_TIMEOUT=6900
export CI_REDIS_AVAILABLE=0 DASHBOARD_URL=https://ci.aztec-labs.com
export DEFAULT_BRANCH=main
export RUN_ID="${GITHUB_RUN_ID:?}" JOB_ID=oxide-ci INSTANCE_POSTFIX=oxide-ci
export CI3_PASS_ENV=DASHBOARD_URL

# The GitHub runner writes its log to S3. The EC2 worker discovers Redis.
# shellcheck disable=SC1091
NO_CD=1 source ./ci3/source
export CI_DASHBOARD
CI_DASHBOARD=$(ci_dashboard_section)
export DENOISE=1 DENOISE_WIDTH=32
DENOISE_DISPLAY_NAME="bootstrap_ec2 './bootstrap.sh $mode'" \
  denoise "exec bootstrap_ec2 './bootstrap.sh $mode'" | add_timestamps | DUP=1 cache_log "CI run" "$RUN_ID"
