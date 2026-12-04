#!/usr/bin/env bash
set -euo pipefail

workspace_test_cmds() (
  cd -P yarn-project || return 1
  local workspaces name location script files file
  local jest='NODE_NO_WARNINGS=1 node --experimental-vm-modules ../node_modules/.bin/jest'

  workspaces=$(yarn workspaces list --json | jq -r '
    select((.name // "") | (test("^@[^/]+/") and . != "@oxide/end-to-end")) | [.name, .location] | @tsv
  ') || return 1
  while IFS=$'\t' read -r name location; do
    [ -n "$name" ] || continue
    script=$(jq -r '.scripts.test // empty' "$location/package.json") || return 1
    [ -n "$script" ] || continue
    case "$script" in
      "$jest"|"$jest --forceExit"|"$jest --runInBand")
        if ! files=$(yarn workspace "$name" run test --runInBand --listTests --json | jq -er '.[]'); then
          echo "Could not list Jest tests for $name." >&2
          return 1
        fi
        while IFS= read -r file; do
          printf 'disabled-cache cd yarn-project && yarn workspace %q run test --runInBand --runTestsByPath %q\n' \
            "$name" "${file#"$PWD/$location/"}"
        done <<< "$files"
        ;;
      *)
        printf 'disabled-cache cd yarn-project && yarn workspace %q run test\n' "$name"
        ;;
    esac
  done <<< "$workspaces"
)

test_cmds() {
  if [ "$#" -gt 1 ]; then
    echo "Specify at most one end-to-end suite." >&2
    return 1
  fi
  local requested=${1:-}
  local test_dir=yarn-project/end-to-end/src
  local file suite
  shopt -s globstar nullglob
  local files=("$test_dir"/**/*.test.{js,mjs,ts})
  if [ "${#files[@]}" -eq 0 ]; then
    echo "No end-to-end test files found in $test_dir." >&2
    return 1
  fi

  if [ -z "$requested" ]; then
    printf 'disabled-cache %s\n' \
      './bootstrap.sh format --check' \
      './bootstrap.sh lint' \
      'bash .github/test-forge.sh' \
      './noir-projects/bootstrap.sh test' \
      'yarn deploy:test'
  fi

  for file in "${files[@]}"; do
    suite=${file#"$test_dir/"}
    suite=${suite%.test.*}
    if [ -z "$requested" ] || [ "$requested" = "$suite" ]; then
      printf 'disabled-cache cd yarn-project && LOG_LEVEL=warn yarn workspace @oxide/end-to-end run test:e2e %q\n' "$suite"
      [ -z "$requested" ] || return 0
    fi
  done

  if [ -n "$requested" ]; then
    echo "Unknown end-to-end suite: $requested" >&2
    return 1
  fi
  workspace_test_cmds
}

run_ci() {
  local commands='' jobs=${CI3_JOBS:-4}
  if [ "$#" -gt 1 ] || [ -n "${1:-}" ]; then
    commands=$(test_cmds "$@")
  fi
  if ! [[ "$jobs" =~ ^[1-9][0-9]*$ ]]; then
    echo "CI3_JOBS must be a positive integer." >&2
    return 1
  fi
  cd -P .
  if [ "$(uname -s)" != Linux ] || [[ "$PWD" =~ [[:space:]] ]]; then
    echo "CI3 needs a Linux checkout at a path without whitespace." >&2
    return 1
  fi
  if [ ! -x ci3/parallelize ]; then
    echo "Initialize CI3 with: git submodule update --init ci3" >&2
    return 1
  fi
  command -v parallel >/dev/null || { echo "CI3 needs GNU Parallel." >&2; return 1; }

  export CI_REDIS_AVAILABLE=0 DASHBOARD_URL="${DASHBOARD_URL:-https://ci.aztec-labs.com}"
  bash .github/ci3-build.sh
  local archive=noir-projects/pinned-noir-artifacts.tar.gz
  local manifest=noir-projects/pinned-noir-artifacts.json
  git ls-files --error-unmatch -- "$archive" "$manifest" >/dev/null
  git diff --exit-code --stat -- "$manifest" l1-contracts/src/generated/ yarn-project/oxide-lib-tee/src/oxide_constants.gen.ts
  # gzip versions can encode the same tar file differently.
  if ! git show ":$archive" | gzip -dc | cmp -s - <(gzip -dc "$archive"); then
    echo "The Noir artifacts differ from the committed pin." >&2
    return 1
  fi

  if [ -z "$commands" ]; then
    commands=$(test_cmds)
  fi

  # Run each test and print its output on failure. The CI3 worker owns run logging.
  export USE_TEST_CACHE=0 ALLOW_FLAKES=0 DUMP_FAIL=1 NO_CACHE_UPLOAD=1 NO_FAIL_FAST=1
  export TIMEOUT=28m
  exec ci3/parallelize "$jobs" <<< "$commands"
}

command=$1
shift
case "$command" in
  ci) run_ci "$@" ;;
  test_cmds) test_cmds "$@" ;;
esac
