#!/usr/bin/env bash
# Top-level BUILD bootstrap. Fans out to each subproject's own bootstrap.sh:
#   shared-l1/   (forge)    noir-projects/  (nargo)    yarn-project/  (TypeScript)
#
# Usage:
#   ./bootstrap.sh                # build every subproject (default)
#   ./bootstrap.sh format         # fan out formatters (forge fmt / nargo fmt / prettier)
#   ./bootstrap.sh format --check # same, check-only (CI mode, non-zero on diffs)
#   ./bootstrap.sh test           # fan out each subproject's test suite
#   ./bootstrap.sh clean-lite     # fan out each subproject's artifact clean (keeps node_modules)
#   ./bootstrap.sh clean          # git clean -ffdx scoped to oxide-infra/ — nukes ALL untracked
#                                 #   under this directory, including submodule contents
set -euo pipefail
cd "$(dirname "$0")"

SUBPROJECTS=(shared-l1 noir-projects yarn-project)

build() {
  echo "==> shared-l1: deps"
  ./shared-l1/bootstrap.sh deps
  echo "==> noir-projects: build"
  ./noir-projects/bootstrap.sh
  echo "==> shared-l1: generate + build"
  ./shared-l1/bootstrap.sh
  echo "==> yarn-project: build"
  ./yarn-project/bootstrap.sh
}

# Fans the verb out to every subproject, continuing on failure so one broken
# subproject doesn't mask the rest, then exits non-zero if any failed.
fanout() {
  local verb="$1"; shift
  local failed=()
  for p in "${SUBPROJECTS[@]}"; do
    echo "==> $p: $verb"
    ./"$p"/bootstrap.sh "$verb" "$@" || failed+=("$p")
  done
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "$verb failures in: ${failed[*]}" >&2
    return 1
  fi
}

clean() {
  echo "WARNING: git clean -ffdx erases ALL untracked files under oxide-infra/, including submodule contents."
  echo -n "Continue? [y/N] "
  read -r reply
  [[ "$reply" =~ ^[yY]([eE][sS])?$ ]] || { echo "aborted"; exit 1; }
  git clean -ffdx
}

cmd="${1:-}"
shift || true
case "$cmd" in
  "")         build ;;
  format)     fanout format "$@" ;;
  test)       fanout test "$@" ;;
  clean-lite) fanout clean-lite "$@" ;;
  clean)      clean ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [format [--check]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
