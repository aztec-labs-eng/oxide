#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

SUBMODULE="$(cd ../aztec_packages && pwd)"
test -x "$SUBMODULE/l1-contracts/solc-0.8.30" \
  || { echo "Run aztec_packages/bootstrap.sh first" >&2; exit 1; }

forge build
