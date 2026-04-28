#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/asserted_token_contract"

ROOT="$(cd ../.. && pwd)"
SUBMODULE="$ROOT/aztec_packages"
NARGO="${NARGO:-$SUBMODULE/noir/noir-repo/target/release/nargo}"
BB="${BB:-$SUBMODULE/barretenberg/cpp/build/bin/bb}"

test -x "$NARGO" || { echo "nargo not found at $NARGO; bootstrap aztec_packages first" >&2; exit 1; }
test -x "$BB" || { echo "bb not found at $BB; bootstrap aztec_packages first" >&2; exit 1; }

"$NARGO" compile --silence-warnings --inliner-aggressiveness 0 --package asserted_token_contract

JSON="target/asserted_token_contract-AssertedTokenContract.json"
"$BB" aztec_process -i "$JSON" -o "$JSON" -f
