#!/usr/bin/env bash
# The subsidy check (README.md). CI runs it in ci-forge.yml, and the main forge step there skips the subsidy tests.
# Needs aztec-forge and python3. PYTHON and FORGE override the commands. Arguments after the options go to forge test.
#   --evidence-glob  print the glob of the subsidy tests and exit
#   --results FILE   keep the forge results in FILE
# Each stage runs even when an earlier one fails, so one run shows every failure. The check fails at the end.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
L1=$(cd "$HERE/.." && pwd)
PYTHON=${PYTHON:-python3}
FORGE=${FORGE:-aztec-forge}
EVIDENCE=$("$PYTHON" -I -c "import sys; sys.path.insert(0, '$HERE'); import registry; print(registry.EVIDENCE)")

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
RESULTS="$WORK/results.json"

while [ $# -gt 0 ]; do
  case "$1" in
    --evidence-glob)
      echo "$EVIDENCE"
      exit 0
      ;;
    --results)
      RESULTS=$2
      shift 2
      ;;
    *) break ;;
  esac
done

FAILED=()
stage() {
  local name=$1
  shift
  echo "== $name"
  "$@" || FAILED+=("$name")
}

# forge prints only JSON with --json, so registry.py prints each failure with its reason and logs.
forge_stage() {
  (cd "$L1" && "$FORGE" test --json --match-path "$EVIDENCE" "$@") > "$RESULTS"
}

stage "The generated tests are current, and every routed flow and gas row has its check" "$PYTHON" -I "$HERE/gen.py" --check
stage "The registry finds every shape of subsidy and refuses missing evidence" "$PYTHON" -I "$HERE/test_registry.py"
stage "forge: every subsidy test ($EVIDENCE) passes" forge_stage "$@"
stage "Every subsidy has passing forge evidence or an exemption" "$PYTHON" -I "$HERE/registry.py" "$RESULTS"

if [ ${#FAILED[@]} -gt 0 ]; then
  echo "check.sh: ${#FAILED[@]} stage(s) failed:" >&2
  printf '  - %s\n' "${FAILED[@]}" >&2
  exit 1
fi
