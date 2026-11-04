#!/usr/bin/env bash
# The subsidy proof check (README.md). CI runs it in ci-forge.yml.
# Needs aztec-forge and the Python packages in requirements.txt. PYTHON, HALMOS and SOLIFT override the commands.
# Each stage runs even when an earlier one fails, so one run shows every failure. The check fails at the end.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
L1=$(cd "$HERE/../.." && pwd)
PYTHON=${PYTHON:-python3}
HALMOS=${HALMOS:-halmos}
SOLIFT=${SOLIFT:-solift}
export FOUNDRY_PROFILE=subsidy-proofs
# solift builds and tests with this forge, in the solift stage and in every script that loads the models.
export SOLIFT_FORGE=aztec-forge

SHIM=$(mktemp -d)
LOG=$(mktemp)
RESULTS=$(mktemp)
WORK=$(mktemp -d)
trap 'rm -rf "$SHIM" "$LOG" "$RESULTS" "$WORK"' EXIT

FAILED=()
stage() {
  local name=$1
  shift
  echo "== $name"
  "$@" || FAILED+=("$name")
}

vectors_stage() {
  "$PYTHON" -I "$HERE/formulas/gen.py" --vectors && (cd "$L1" && aztec-forge test)
}

# solift runs every spec of subsidy_specs/specs.py: it extracts each model from the source, links it to the bytecode with
# Halmos, samples vectors, and proves the theorems. It fails when a result is not the expected one.
solift_stage() {
  (cd "$HERE" && PYTHONDONTWRITEBYTECODE=1 "$SOLIFT" run subsidy_specs.specs:SPECS --root "$L1" \
    --workspace "$WORK/solift" --results "$WORK/solift-results.json")
}

# Halmos calls `forge`, and needs build outputs with the AST: it skips, with only a warning, a contract whose cached
# output has none. So it builds from an empty output directory. Halmos also reports a test that stops at the loop bound
# as a pass with a warning. Each warning fails the check, and so does any check_ function without a PASS line.
halmos_stage() {
  local status=0
  ln -sf "$(command -v aztec-forge)" "$SHIM/forge"
  rm -rf "$HERE/out" "$HERE/cache"
  (cd "$L1" && PATH="$SHIM:$PATH" "$HALMOS" --root "$L1" --forge-build-out proofs/subsidies/out --loop 4) 2>&1 |
    tee "$LOG" || status=$?
  local folded
  folded=$(sed 's/\x1b\[[0-9;]*m//g' "$LOG" | tr -s ' \n' '  ')
  if grep -q "loop unrolling bound" <<< "$folded"; then
    echo "check.sh: a path stopped at the loop bound, so the proof is not complete" >&2
    status=1
  fi
  if grep -q "parsing failure" <<< "$folded"; then
    echo "check.sh: Halmos skipped a contract, so its checks did not run" >&2
    status=1
  fi
  local declared passed
  declared=$(grep -ho "function check_[A-Za-z0-9_]*" "$HERE"/test/*.sol | sort -u | wc -l)
  passed=$(sed 's/\x1b\[[0-9;]*m//g' "$LOG" | grep -c "^\[PASS\] check_" || true)
  if [ "$passed" -ne "$declared" ]; then
    echo "check.sh: $passed of the $declared Halmos checks passed" >&2
    status=1
  fi
  return $status
}

stage "The generated files match formulas/subsidies.py" "$PYTHON" -I "$HERE/formulas/gen.py" --check
stage "z3: each formula has no farming, and every mainnet flow is live at its target" \
  "$PYTHON" -I "$HERE/formulas/prove.py" --results "$RESULTS"
stage "Every routed mainnet flow has its gas row and config" "$PYTHON" -I "$HERE/subsidy_specs/flow_theorems.py" --problems
stage "solift: each model links to the bytecode, and its theorems hold" solift_stage
stage "The models that solift extracts equal the formulas" \
  "$PYTHON" -I "$HERE/subsidy_specs/equivalence.py" "$WORK/equivalence"
stage "The generated Solidity gives the z3 model's result on every vector" vectors_stage
stage "Halmos: each contract is its formula, the reads, the known gaps, and the operator facts they rest on" halmos_stage
stage "The registry finds every shape of subsidy and refuses missing evidence" \
  "$PYTHON" -I "$HERE/formulas/test_registry.py"
stage "Every subsidy contract is proved or exempt, with the evidence the registry needs" \
  "$PYTHON" -I "$HERE/formulas/registry.py" "$RESULTS" "$LOG"

if [ ${#FAILED[@]} -gt 0 ]; then
  echo "check.sh: ${#FAILED[@]} stage(s) failed:" >&2
  printf '  - %s\n' "${FAILED[@]}" >&2
  exit 1
fi
