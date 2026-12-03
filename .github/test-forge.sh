#!/usr/bin/env bash
# Runs the l1-contracts Forge gates after ./l1-contracts/bootstrap.sh has built the contracts:
#   1. `aztec-forge test`, with no coverage instrumentation, so the gas guards apply. On a failure, it runs the failed
#      tests again with their traces.
#   2. The subsidy check on the results of step 1 (l1-contracts/subsidy-check/README.md).
#   3. `aztec-forge coverage`, which writes l1-contracts/lcov.info.
#   4. A gate on the line coverage of src/core at OXIDE_COVERAGE_MIN percent (default 80).
#
# Usage, from the repository root: bash .github/test-forge.sh
set -euo pipefail

if [ ! -d l1-contracts ] || [ ! -d .github ]; then
  echo "Run this script from the repository root." >&2
  exit 2
fi

coverage_min="${OXIDE_COVERAGE_MIN:-80}"
if ! [[ "$coverage_min" =~ ^[0-9]+$ ]]; then
  echo "OXIDE_COVERAGE_MIN must be a whole number: $coverage_min" >&2
  exit 2
fi

work_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/test-forge.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT
forge_results="$work_dir/forge-results.json"

echo "::group::forge test"
# The results hold no traces: with -vvv they hold the trace of every test, about 2 GB.
(
  cd l1-contracts
  aztec-forge test --json-file "$forge_results" || {
    aztec-forge test --rerun -vvv
    exit 1
  }
)
echo "::endgroup::"

echo "::group::subsidy check"
./l1-contracts/subsidy-check/check.sh --forge-results "$forge_results"
echo "::endgroup::"

echo "::group::forge coverage (lcov)"
# FORGE_COVERAGE=1 skips the gas bounds that coverage instrumentation breaks (see TeeRegistry.t.sol).
# Bench tests do not add coverage. The bb-emitted verifiers in src/generated overflow the stack with the optimizer
# off, and the gate does not read them, so they are skipped, together with test/generated, whose tests deploy them.
(
  cd l1-contracts
  FORGE_COVERAGE=1 aztec-forge coverage --no-match-test "Bench" --report lcov \
    --skip 'src/generated/**' --skip 'test/generated/**'
)
echo "::endgroup::"

echo "::group::Gate core src coverage at ${coverage_min}%"
# Counts only src/core, without the vendored nitro-validator attestation forks.
awk -v MIN="$coverage_min" '
  /^SF:/ {
    sf = substr($0, 4)
    keep = (sf ~ /^src\/core\//) && (sf !~ /\/(Asn1Decode|CertManager|ECDSA384Jacobian|NitroValidator)\.sol$/)
    if (keep) files++
    next
  }
  keep && /^DA:/ {
    split(substr($0, 4), parts, ",")
    total++
    if (parts[2] > 0) hit++
  }
  END {
    if (total == 0) {
      print "no core src lines found in lcov.info" > "/dev/stderr"
      exit 1
    }
    pct = (hit * 100.0 / total)
    printf "core src coverage: %d/%d files measured, %d/%d lines hit = %.2f%%\n", files, files, hit, total, pct
    printf "gate: %d%%\n", MIN
    if (pct < MIN + 0) exit 1
  }
' l1-contracts/lcov.info
echo "::endgroup::"
