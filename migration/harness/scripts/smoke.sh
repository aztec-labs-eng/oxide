#!/usr/bin/env bash
# Re-run the bridge + account-create smoke test against a running rollup. Usage: smoke.sh v4|v5
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
case "${1:-}" in
  v4) smoke v4 ;;
  v5) smoke v5 ;;
  *) die "usage: smoke.sh v4|v5" ;;
esac
