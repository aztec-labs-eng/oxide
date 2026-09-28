#!/usr/bin/env bash
# Build the Forge artifacts that the coverage tests read. Include the AST, as the e2e build job does.
set -euo pipefail
cd "$(dirname "$0")"
source ../../../../aztec-toolchain.sh
require_aztec_toolchain aztec-forge
rm -rf out cache
FOUNDRY_AST=true aztec-forge build
