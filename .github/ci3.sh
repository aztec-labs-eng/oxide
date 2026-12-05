#!/usr/bin/env bash
# Runs Oxide tests on the pinned CI3 worker.
set -euo pipefail
set +x
cd "$(dirname "$0")/.."

case "${1:-launch}" in
  worker)
    [ "$#" -eq 1 ] || exit 1
    # Remove checkout credentials from the environment and remote URL before the build.
    git remote set-url origin "https://github.com/${GITHUB_REPOSITORY:?}.git"
    unset GITHUB_TOKEN AWS_TOKEN
    unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
    unset GOOGLE_APPLICATION_CREDENTIALS NETWORK_ENV_FILE
    export CI=1 AWS_EC2_METADATA_DISABLED=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    # shellcheck source=aztec-toolchain.sh
    source ./aztec-toolchain.sh
    export PATH="$HOME/.aztec/current/bin:$HOME/.aztec/bin:$PATH"
    if ! command -v aztec-up >/dev/null 2>&1; then
      curl -fsSL https://install.aztec.network | NON_INTERACTIVE=1 VERSION="$AZTEC_TOOLCHAIN_VERSION" bash
    fi
    aztec-up install "$AZTEC_TOOLCHAIN_VERSION"
    aztec-up use "$AZTEC_TOOLCHAIN_VERSION"
    hash -r
    require_aztec_toolchain aztec-nargo aztec-bb aztec-txe aztec-forge aztec-cast aztec-anvil
    command -v corepack >/dev/null 2>&1 || npm install --global corepack@0.34.6
    corepack enable
    exec ./bootstrap.sh ci
    ;;
  launch)
    [ "$#" -le 1 ] || exit 1
    : "${CI3_AWS_ROLE_ARN:?Set the dedicated CI3 role}"
    : "${CI3_INSTANCE_PROFILE_NAME:?Set the CI3 instance profile}"
    : "${CI3_SECURITY_GROUP_ID:?Set the CI3 security group}"
    if ! [[ "${CI_LOGS_S3_LOCATION:-}" =~ ^s3://[a-z0-9.-]+/[a-zA-Z0-9/_-]+$ ]]; then
      echo "Set CI_LOGS_S3_LOCATION to an Oxide CI log prefix." >&2
      exit 1
    fi
    case "${GITHUB_EVENT_NAME:-}" in
      pull_request)
        [ "${GITHUB_BASE_REF:-}" = main ] && [[ "${PR_NUMBER:-}" =~ ^[1-9][0-9]*$ ]] || exit 1
        export REF_NAME="pr-$PR_NUMBER" PR_BASE_REF=main
        ;;
      push|workflow_dispatch)
        [ "${GITHUB_REF_PROTECTED:-}" = true ] && [ "${GITHUB_REF:-}" = refs/heads/main ] || exit 1
        export REF_NAME=main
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
    export ARCH=amd64 CPUS=32,64 AWS_SHUTDOWN_TIME_FAST=110 SSM_POLL_TIMEOUT=6900
    export CI_REDIS_AVAILABLE=0 DASHBOARD_URL=https://ci.aztec-labs.com
    export DEFAULT_BRANCH=main
    export RUN_ID="${GITHUB_RUN_ID:?}" JOB_ID=oxide-ci INSTANCE_POSTFIX=oxide-ci
    export CI3_PASS_ENV='CI_REDIS_AVAILABLE DASHBOARD_URL'
    exec ./ci3/bootstrap_ec2 'bash .github/ci3.sh worker'
    ;;
  *)
    echo "Usage: bash .github/ci3.sh [launch|worker]" >&2
    exit 1
    ;;
esac
