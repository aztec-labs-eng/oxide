#!/usr/bin/env bash
# Run the Noir unit tests for the workspace (TXE).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -x /opt/homebrew/bin/bash ]]; then
  export PATH="/opt/homebrew/bin:$PATH"
elif [[ -x /usr/local/bin/bash ]]; then
  export PATH="/usr/local/bin:$PATH"
fi
export PATH="$HOME/.aztec/current/bin:$HOME/.aztec/current/node_modules/.bin:$HOME/.aztec/bin:$PATH"

cd "$ROOT"
if command -v aztec-up >/dev/null 2>&1; then
  if aztec_env="$(aztec-up env 2>/dev/null)"; then
    eval "$aztec_env"
    hash -r
  fi
fi
aztec test
