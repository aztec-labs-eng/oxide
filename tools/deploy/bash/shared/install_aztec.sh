#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_PATH:?GITHUB_PATH is required}"
VERSION=5.2.0 bash -i <(curl -fsSL https://install.aztec.network/5.2.0)
printf '%s\n' "$HOME/.aztec/current/bin" >> "$GITHUB_PATH"
