#!/usr/bin/env bash
# Stages a source artifact from a checkout that `./bootstrap.sh` built: the runner of that checkout, with its own Node,
# its old-toolchain binaries, its built code and the Barretenberg reference strings. The artifact needs nothing from
# the machine that runs it except the system directories of PATH.
#
# Usage: migration/stage-source-artifact.sh [--from-checkout] <built checkout> <new stage directory>
#
# `--from-checkout` stages the code under test for the current-code source, in which the current code migrates from
# itself to a second copy of itself. It allows uncommitted changes, because the checkout is not a release and nothing
# pins it.
set -euo pipefail

from_checkout=false
if [ "${1:-}" = "--from-checkout" ]; then
  from_checkout=true
  shift
fi
if [ "$#" -ne 2 ]; then
  echo "Usage: $0 [--from-checkout] <built checkout> <new stage directory>" >&2
  exit 2
fi
checkout=$(cd "$1" && pwd)
stage=$2
if [ -e "$stage" ]; then
  echo "The stage directory $stage exists. Give a new directory." >&2
  exit 1
fi

# shellcheck source=../aztec-toolchain.sh
source "$checkout/aztec-toolchain.sh"
toolchain="$HOME/.aztec/versions/$AZTEC_TOOLCHAIN_VERSION"
if [ ! -x "$toolchain/internal-bin/forge" ]; then
  echo "The Aztec toolchain $AZTEC_TOOLCHAIN_VERSION is not installed. Run: aztec-up install $AZTEC_TOOLCHAIN_VERSION" >&2
  exit 1
fi

commit=$(git -C "$checkout" rev-parse HEAD)
if [ "$from_checkout" = false ] && [ -n "$(git -C "$checkout" status --porcelain --untracked-files=no)" ]; then
  echo "The checkout at $checkout has uncommitted changes. An artifact must match its commit." >&2
  exit 1
fi
runner="$checkout/yarn-project/end-to-end/dest/src/migration_runner/main.js"
if [ ! -f "$runner" ]; then
  echo "The checkout has no built source runner at $runner. Run ./bootstrap.sh first." >&2
  exit 1
fi

# The Aztec L1 deploy runs forge, and forge needs the solc release that the Aztec L1 contracts pin. The artifact
# bundles it, so forge never downloads a compiler.
foundry_toml=$(ls "$checkout"/yarn-project/node_modules/@aztec*/l1-artifacts/l1-contracts/foundry.toml)
solc_version=$(sed -n 's/^solc_version = "\(.*\)"$/\1/p' "$foundry_toml")
solc_bin="$HOME/.svm/$solc_version/solc-$solc_version"
if [ -z "$solc_version" ] || [ ! -x "$solc_bin" ]; then
  echo "Install solc $solc_version (the version that $foundry_toml pins) at $solc_bin first." >&2
  exit 1
fi

node_bin=$(command -v node)
if [ "$("$node_bin" -p 'process.versions.node.split(".")[0]')" != "24" ]; then
  echo "Stage with Node 24, the version that yarn-project targets. Found $("$node_bin" --version)." >&2
  exit 1
fi
platform=$("$node_bin" -p 'process.platform + "-" + process.arch')

echo "Staging oxide $commit on Aztec $AZTEC_TOOLCHAIN_VERSION ($platform) into $stage"
mkdir -p "$stage/bin" "$stage/toolchain" "$stage/noir-projects"
cp "$node_bin" "$stage/bin/node"
# The Aztec L1 deploy runs forge with the bundled solc. The runner never starts anvil: the host owns the L1.
cp "$toolchain/internal-bin/forge" "$stage/toolchain/forge"
cp "$solc_bin" "$stage/toolchain/solc"
rsync -a \
  --exclude='/.yarn/cache' --exclude='.eslintcache' --exclude='/node_modules/.cache' --exclude='coverage' \
  "$checkout/yarn-project/" "$stage/yarn-project/"
for target in "$checkout"/noir-projects/*/target; do
  package=$(basename "$(dirname "$target")")
  mkdir -p "$stage/noir-projects/$package/target"
  cp "$target"/*.json "$stage/noir-projects/$package/target/"
done
CRS_PATH="$stage/crs" "$stage/bin/node" "$stage/yarn-project/end-to-end/dest/src/migration_runner/prepare_crs.js"

cat > "$stage/artifact.json" <<JSON
{
  "format": 1,
  "oxideCommit": "$commit",
  "aztecVersion": "$AZTEC_TOOLCHAIN_VERSION",
  "protocols": [1],
  "platform": "$platform",
  "command": ["./bin/node", "--no-warnings", "./yarn-project/end-to-end/dest/src/migration_runner/main.js"],
  "env": {
    "FORGE_BIN": "\${ARTIFACT_ROOT}/toolchain/forge",
    "FOUNDRY_SOLC": "\${ARTIFACT_ROOT}/toolchain/solc",
    "FOUNDRY_OFFLINE": "true",
    "CRS_PATH": "\${ARTIFACT_ROOT}/crs",
    "OXIDE_MIGRATION_RUNNER_COMMIT": "$commit",
    "OXIDE_MIGRATION_RUNNER_AZTEC_VERSION": "$AZTEC_TOOLCHAIN_VERSION",
    "LOG_LEVEL": "info"
  }
}
JSON

"$stage/bin/node" "$stage/yarn-project/migration-lib/dest/check_artifact.js" "$stage"
du -sh "$stage"
