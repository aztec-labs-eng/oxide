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
  ci|test_cmds) exec bash .github/ci3-tests.sh "$cmd" "$@" ;;
  clean|clean-lite) clean_lite ;;
  *)
    echo "Usage: $0 [build|deps|format [--check]|lint [<package-dir>...]|test|ci [suite]|test_cmds [suite]|clean|clean-lite]" >&2
    exit 1
    ;;
esac
