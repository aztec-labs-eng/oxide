#!/usr/bin/env bash
# The subsidy proof check (README.md). CI runs it in ci-forge.yml.
# Needs aztec-forge and the Python packages in requirements.txt. PYTHON and HALMOS override the commands.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
L1=$(cd "$HERE/../.." && pwd)
PYTHON=${PYTHON:-python3}
HALMOS=${HALMOS:-halmos}
export FOUNDRY_PROFILE=subsidy-proofs

echo "== The generated files match formulas/subsidies.py"
"$PYTHON" -I "$HERE/formulas/gen.py" --check

echo "== z3: each formula has no farming, and the liveness limits of the v6-prod config"
"$PYTHON" -I "$HERE/formulas/prove.py"

echo "== The generated Solidity gives the z3 model's result on every vector"
"$PYTHON" -I "$HERE/formulas/gen.py" --vectors
(cd "$L1" && aztec-forge test)

echo "== Halmos: each contract is its formula, the reads, the known gaps, and the operator facts they rest on"
# Halmos calls `forge`, and needs build outputs with the AST: it skips, with only a warning, a contract whose cached
# output has none. So it builds from an empty output directory. Halmos also reports a test that stops at the loop bound
# as a pass with a warning. Each warning fails the check, and so does any check_ function without a PASS line.
SHIM=$(mktemp -d)
LOG=$(mktemp)
trap 'rm -rf "$SHIM" "$LOG"' EXIT
ln -s "$(command -v aztec-forge)" "$SHIM/forge"
rm -rf "$HERE/out" "$HERE/cache"
status=0
(cd "$L1" && PATH="$SHIM:$PATH" "$HALMOS" --root "$L1" --forge-build-out proofs/subsidies/out --loop 4) 2>&1 |
  tee "$LOG" || status=$?
FOLDED=$(sed 's/\x1b\[[0-9;]*m//g' "$LOG" | tr -s ' \n' '  ')
if grep -q "loop unrolling bound" <<< "$FOLDED"; then
  echo "check.sh: a path stopped at the loop bound, so the proof is not complete" >&2
  status=1
fi
if grep -q "parsing failure" <<< "$FOLDED"; then
  echo "check.sh: Halmos skipped a contract, so its checks did not run" >&2
  status=1
fi
declared=$(grep -ho "function check_[A-Za-z0-9_]*" "$HERE"/test/*.sol | sort -u | wc -l)
passed=$(sed 's/\x1b\[[0-9;]*m//g' "$LOG" | grep -c "^\[PASS\] check_" || true)
if [ "$passed" -ne "$declared" ]; then
  echo "check.sh: $passed of the $declared Halmos checks passed" >&2
  status=1
fi
exit $status
