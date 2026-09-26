#!/usr/bin/env bash
# Rebuilds the pinned forge output that the @oxide/e2e-coverage unit tests read. FOUNDRY_AST=true adds the AST to
# each artifact, as the e2e build job does for the real contracts.
set -euo pipefail
cd "$(dirname "$0")"
rm -rf out cache
FOUNDRY_AST=true aztec-forge build
