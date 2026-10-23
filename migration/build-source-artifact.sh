#!/usr/bin/env bash
# Builds the source artifact of one commit from a clean checkout, checks it, and packs it. The artifact is what the
# migration tests of every later release run for this commit (see migration/README.md).
#
# Usage: migration/build-source-artifact.sh <commit> <output directory>
#
# The script makes a fresh worktree of the commit, installs and builds it with the commit's own pinned Aztec toolchain,
# stages and checks the runner, and writes `oxide-source-<commit>-<platform>.tar.zst` with its sha256. Add the printed
# entry to migration/sources.json and publish the file at the list's `artifactBaseUrl`.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <commit> <output directory>" >&2
  exit 2
fi
repo=$(git rev-parse --show-toplevel)
commit=$(git -C "$repo" rev-parse --verify "$1^{commit}")
mkdir -p "$2"
out=$(cd "$2" && pwd)

# The work directory stays short: native Aztec services in the build and the check put Unix sockets under it, and a
# socket path must stay under about 100 bytes.
work=$(mktemp -d /tmp/oxide-source-artifact-XXXXXX)
cleanup() {
  git -C "$repo" worktree remove --force "$work/checkout" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

echo "Checking out $commit into a clean worktree"
git -C "$repo" worktree add --detach "$work/checkout" "$commit"
checkout="$work/checkout"

# The commit's own toolchain, named explicitly, so a cache or the current `aztec-up use` cannot change it.
# shellcheck source=../aztec-toolchain.sh
source "$checkout/aztec-toolchain.sh"
toolchain="$HOME/.aztec/versions/$AZTEC_TOOLCHAIN_VERSION"
if [ ! -x "$toolchain/bin/aztec" ]; then
  echo "Install the commit's toolchain first: aztec-up install $AZTEC_TOOLCHAIN_VERSION" >&2
  exit 1
fi
export PATH="$toolchain/bin:$PATH"

echo "Installing and building $commit with Aztec $AZTEC_TOOLCHAIN_VERSION"
(cd "$checkout" && ./bootstrap.sh)

"$checkout/migration/stage-source-artifact.sh" "$checkout" "$work/stage"

platform=$(node -p 'process.platform + "-" + process.arch')
file="oxide-source-$commit-$platform.tar.zst"
echo "Packing $file"
tar -C "$work/stage" -cf - . | zstd -T0 -12 -q -o "$out/$file"
sha256=$(sha256sum "$out/$file" | cut -d' ' -f1)
echo "$sha256  $file" > "$out/$file.sha256"
# The commit's own staging script sets the protocols of its runner, so the entry takes the highest one from the manifest.
protocol=$(node -p 'Math.max(...JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).protocols)' \
  "$work/stage/artifact.json")

cat <<JSON
Built $out/$file ($(du -h "$out/$file" | cut -f1)). Its entry for migration/sources.json:
  {
    "id": "<name>",
    "kind": "inter-rollup",
    "oxideCommit": "$commit",
    "aztecVersion": "$AZTEC_TOOLCHAIN_VERSION",
    "protocol": $protocol,
    "portals": ["dai"],
    "artifact": { "file": "$file", "sha256": "$sha256" }
  }
JSON
