#!/usr/bin/env bash
# Local build, format, lint, and test entry point. No deployment is performed.
set -euo pipefail
cd "$(dirname "$0")"

deps() {
  ./l1-contracts/bootstrap.sh deps
}

build() {
  deps
  if [ "${NOIR_BUILD_CACHE_HIT:-false}" != true ]; then
    ./noir-projects/bootstrap.sh
  fi
  ./l1-contracts/bootstrap.sh generate
  ./l1-contracts/bootstrap.sh build
  (cd yarn-project && ./bootstrap.sh build --skip-install)
  # The pin needs yarn-project's @aztec-labs/stdlib for class ids, so it runs last.
  ./noir-projects/pin.sh
}

# Prepare the pinned toolchain before CI3 starts tests on its worker.
setup_ci_worker() {
  # Remove checkout credentials from the environment and remote URL before the build.
  git remote set-url origin "https://github.com/${GITHUB_REPOSITORY:?}.git"
  unset GITHUB_TOKEN AWS_TOKEN
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  unset GOOGLE_APPLICATION_CREDENTIALS NETWORK_ENV_FILE
  export AWS_EC2_METADATA_DISABLED=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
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
}

ci_build() {
  bash scripts/ci3-build.sh
  local archive=noir-projects/pinned-noir-artifacts.tar.gz
  local manifest=noir-projects/pinned-noir-artifacts.json
  git ls-files --error-unmatch -- "$archive" "$manifest" >/dev/null
  git diff --exit-code --stat -- "$manifest" l1-contracts/src/generated/ yarn-project/oxide-lib-tee/src/oxide_constants.gen.ts
  # gzip versions can encode the same tar file differently.
  if ! git show ":$archive" | gzip -dc | cmp -s - <(gzip -dc "$archive"); then
    echo "The Noir artifacts differ from the committed pin." >&2
    return 1
  fi
}

ci() (
  if [ "$#" -gt 1 ] || [ -n "${1:-}" ]; then
    scripts/test-cmds.sh "$@" >/dev/null
  fi
  local target=ci
  if [ -n "${1:-}" ]; then
    export CI3_SUITE=$1
    target=e2e-tests
  else
    unset CI3_SUITE
  fi
  if [ "$(uname -s)" != Linux ] || [[ "$PWD" =~ [[:space:]] ]]; then
    echo "CI3 needs a Linux checkout at a path without whitespace." >&2
    return 1
  fi
  if [ ! -x ci3/test_engine ]; then
    echo "Initialize CI3 with: git submodule update --init ci3" >&2
    return 1
  fi
  if (( BASH_VERSINFO[0] < 5 )); then
    echo "CI3 needs Bash 5 or newer." >&2
    return 1
  fi

  if [ "${CI:-0}" = 1 ]; then
    setup_ci_worker
  else
    export CI_REDIS_AVAILABLE=${CI_REDIS_AVAILABLE:-0}
  fi
  # shellcheck disable=SC1091
  NO_CD=1 source ./ci3/source_bootstrap ci

  export CI3_JOBS=${CI3_JOBS:-4}
  if ! [[ "$CI3_JOBS" =~ ^[1-9][0-9]*$ ]]; then
    echo "CI3_JOBS must be a positive integer." >&2
    return 1
  fi
  # test_engine calls parallelize without arguments. Keep the Oxide test slot limit.
  # shellcheck disable=SC2329
  parallelize() { command parallelize "$CI3_JOBS" "$@"; }
  export -f parallelize
  export DENOISE=1 DUMP_FAIL=1 USE_TEST_CACHE=0 ALLOW_FLAKES=0 NO_FAIL_FAST=1 TIMEOUT=28m

  local make_pid='' test_engine_pid='' temp_dir
  temp_dir=$(mktemp -d)
  export TMPDIR=$temp_dir test_cmds_file="$temp_dir/test_cmds"
  : > "$test_cmds_file"
  # shellcheck disable=SC2329
  cleanup_ci() {
    if [ -n "$make_pid" ]; then
      kill -TERM -- "-$make_pid" 2>/dev/null || true
      wait "$make_pid" 2>/dev/null || true
    fi
    if [ -n "$test_engine_pid" ]; then
      kill -TERM -- "-$test_engine_pid" 2>/dev/null || true
      wait "$test_engine_pid" 2>/dev/null || true
    fi
    rm -rf -- "$temp_dir"
  }
  trap cleanup_ci EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  setsid color_prefix test-engine "exec denoise 'exec test_engine \"\$test_cmds_file\"'" &
  test_engine_pid=$!
  setsid make "$target" &
  make_pid=$!
  wait "$make_pid"
  make_pid=''
  printf 'STOP\n' | atomic_append "$test_cmds_file"
  wait "$test_engine_pid"
)

format() {
  ./noir-projects/bootstrap.sh format "$@"
  ./l1-contracts/bootstrap.sh format "$@"
  (cd yarn-project && ./bootstrap.sh format "$@")
}

lint() {
  ./l1-contracts/bootstrap.sh lint
  (cd yarn-project && ./bootstrap.sh lint "$@")
}

test_cmd() {
  local failed=()
  ./noir-projects/bootstrap.sh test "$@" || failed+=(noir-projects)
  ./l1-contracts/bootstrap.sh test "$@" || failed+=(l1-contracts)
  (cd yarn-project && ./bootstrap.sh test "$@") || failed+=(yarn-project)
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "test failures in: ${failed[*]}" >&2
    return 1
  fi
}

# Only remove known build outputs. Untracked source and fixtures are kept.
clean_lite() {
  ./noir-projects/bootstrap.sh clean-lite
  ./l1-contracts/bootstrap.sh clean-lite
  (cd yarn-project && ./bootstrap.sh clean-lite)
}

cmd="${1:-build}"
shift || true
case "$cmd" in
  build)      build ;;
  deps)       deps ;;
  format)     format "$@" ;;
  lint)       lint "$@" ;;
  test)       test_cmd "$@" ;;
  ci)         ci "$@" ;;
  ci-build)   ci_build ;;
  test_cmds)  exec ./scripts/test-cmds.sh "$@" ;;
  clean|clean-lite) clean_lite ;;
  *)
    echo "Usage: $0 [build|deps|format [--check]|lint [<package-dir>...]|test|ci [suite]|test_cmds [suite]|clean|clean-lite]" >&2
    exit 1
    ;;
esac
