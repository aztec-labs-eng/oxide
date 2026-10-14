#!/usr/bin/env bash
# Runs the inter-rollup migration tests on this checkout: every source in migration/sources.json migrates to
# the destination, this checkout.
#
# Usage: migration/test.sh [<source id>[,<source id>...]]
#
# To run only some read paths of the frozen chain, set OXIDE_MIGRATION_READ_PATHS, for example to `snapshot`.
#
# Run ./bootstrap.sh once before, as for any e2e suite. The suite takes each pinned source artifact from
# ~/.cache/oxide-migration/<sha256>.tar.zst, or fetches it from the artifactBaseUrl of the source list, and checks its
# digest. The release is private, so an unauthenticated fetch fails. Download each artifact into the cache first:
#   gh release download migration-sources --pattern <file> --output ~/.cache/oxide-migration/<sha256>.tar.zst
# Logs of every process stay in $OXIDE_MIGRATION_LOG_DIR, by default a new directory under the system temp directory.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)

# shellcheck source=../aztec-toolchain.sh
source "$root/aztec-toolchain.sh"
require_aztec_toolchain aztec-anvil aztec-forge
# This checkout's toolchain, named explicitly, so the shell's `aztec-up use` cannot change which anvil and forge run.
toolchain="$HOME/.aztec/versions/$AZTEC_TOOLCHAIN_VERSION/internal-bin"
export ANVIL_BIN="$toolchain/anvil" FORGE_BIN="$toolchain/forge"

if [ -n "${1:-}" ]; then
  export OXIDE_MIGRATION_SOURCES="$1"
fi
export OXIDE_MIGRATION_LOG_DIR="${OXIDE_MIGRATION_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/oxide-migration-XXXXXX")}"
echo "Logs of every process: $OXIDE_MIGRATION_LOG_DIR"

cd "$root/yarn-project"
yarn workspace @oxide/migration-lib run build
# The current-code source stages the current code's runner from the compiled end-to-end package.
yarn workspace @oxide/end-to-end run build
yarn workspace @oxide/end-to-end run test:migration
