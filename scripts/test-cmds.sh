#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "$0")/.."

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

checks_test_cmds() {
  printf 'disabled-cache %s\n' \
    'cd yarn-project && ./bootstrap.sh lint' \
    'yarn deploy:test'
}

e2e_test_cmds() {
  local requested=${1:-} mode=${2:-full}
  local test_dir=yarn-project/end-to-end/src
  local file suite
  shopt -s globstar nullglob
  local files=("$test_dir"/**/*.test.{js,mjs,ts})
  if [ "${#files[@]}" -eq 0 ]; then
    echo "No end-to-end test files found in $test_dir." >&2
    return 1
  fi
  for file in "${files[@]}"; do
    suite=${file#"$test_dir/"}
    suite=${suite%.test.*}
    if [ "$mode" = fast ]; then
      case "$suite" in
        e2e_tipped_withdrawal/regular_withdrawal|e2e_tipped_withdrawal/refund_withdrawal|e2e_tipped_withdrawal/refund_prover_claim) continue ;;
      esac
    fi
    if [ -z "$requested" ] || [ "$requested" = "$suite" ]; then
      printf 'disabled-cache cd yarn-project && LOG_LEVEL=warn yarn workspace @oxide/end-to-end run test:e2e %q\n' "$suite"
      [ -z "$requested" ] || return 0
    fi
  done
  if [ -n "$requested" ]; then
    echo "Unknown end-to-end suite: $requested" >&2
    return 1
  fi
}

forge_cmd='bash .github/test-forge.sh'
noir_cmd='./noir-projects/bootstrap.sh check && ./noir-projects/bootstrap.sh test --skip-build'
kind=all
if [ "${1:-}" = --kind ]; then
  [ "$#" -eq 2 ] || { echo "Usage: $0 [suite | --kind checks|forge|noir|unit|e2e|e2e-fast]" >&2; exit 1; }
  case "$2" in
    checks|forge|noir|unit|e2e|e2e-fast) kind=$2 ;;
    *) echo "Unknown test kind: $2" >&2; exit 1 ;;
  esac
elif [ "$#" -gt 1 ]; then
  echo "Specify at most one end-to-end suite." >&2
  exit 1
elif [ -n "${1:-}" ]; then
  e2e_test_cmds "$1"
  exit
fi

case "$kind" in
  all)
    commands=$(e2e_test_cmds)
    checks_test_cmds
    printf 'disabled-cache %s\n' "$forge_cmd" "$noir_cmd"
    printf '%s\n' "$commands"
    workspace_test_cmds
    ;;
  checks) checks_test_cmds ;;
  forge) printf 'disabled-cache %s\n' "$forge_cmd" ;;
  noir) printf 'disabled-cache %s\n' "$noir_cmd" ;;
  unit) workspace_test_cmds ;;
  e2e) e2e_test_cmds "${CI3_SUITE:-}" ;;
  e2e-fast) e2e_test_cmds "" fast ;;
  *) echo "Unknown test kind: $kind" >&2; exit 1 ;;
esac
