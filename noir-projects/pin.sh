#!/usr/bin/env bash
# Pins the compiled artifacts of the Noir packages that obsidion-wallet builds from this repository, the way aztec-node
# pins its standard contracts: one committed archive, and a manifest of what it holds. The wallet reads the pin and does
# not compile these packages, so a deployed L2 class or the vk of a deployed refund verifier moves only when somebody
# repins. The regular build keeps writing fresh, untracked artifacts under <package>/target/, and the consumers in this
# repository still read target/.
#   pinned-noir-artifacts.tar.gz — <package>/<artifact>.json for each package, and <package>/vk for each circuit: the EVM
#                                  vk that its verifier in l1-contracts/src/generated/ is generated from
#   pinned-noir-artifacts.json   — the sha256 of each file in the archive, the class id of each contract, and the
#                                  kind of each package
#
# A package's kind says what a change to it breaks. ci-noir-pin-gate.yml requires the noir-pin-breaking label on a PR
# that moves a class id or vk of a kind other than test:
#   core      — the live network's core contracts: compatible again only after users migrate
#   periphery — contracts beside the core: compatible again once they are redeployed
#   refund    — refund circuits: a deployed portal keeps its verifier, so only the next migration changes
#   test      — sandbox test contracts: breaks nothing
#
# ./bootstrap.sh re-pins after every build, so a change to a pinned package rewrites both files, and the PR commits them
# with the change. CI fails when the committed pin differs from what the tree builds.
#
# The compiler writes absolute paths of this checkout and of nargo's dependency cache into an artifact's file_map. The
# pin makes them relative, and the archive has fixed ordering, owners, modes and times, so a pin made on another machine
# has the same bytes. A class id and a vk do not use these paths.
#
# Requires GNU tar (gtar on macOS) and `yarn install` in yarn-project/, for @aztec-labs/stdlib.
#
# Usage:
#   ./pin.sh [<package>...]          # repin from the artifacts the current tree last built (default: all)
#   ./pin.sh --check [<package>...]  # fail when the pin is inconsistent or differs from the built artifacts (CI)
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
ARCHIVE=pinned-noir-artifacts.tar.gz
MANIFEST=pinned-noir-artifacts.json
# <package>:<kind>
PINNED=(
  oxide_token_contract:core
  broadcaster_contract:periphery
  passkey_test_account_contract:test
  name_notification_test_contract:test
  frozen_notes_refund:refund
  frozen_deposits_refund:refund
  unprocessed_deposit_refund:refund
)
PACKAGES=("${PINNED[@]%%:*}")

TAR=tar
tar --version 2>/dev/null | grep -q 'GNU tar' || TAR=gtar
"$TAR" --version 2>/dev/null | grep -q 'GNU tar' || {
  echo "GNU tar not found; install it (macOS: 'brew install gnu-tar')." >&2
  exit 1
}

relative_paths() {
  # shellcheck disable=SC2016 # the quoted text is JavaScript
  ROOT="$ROOT" node -e '
    const text = require("node:fs").readFileSync(process.argv[1], "utf8");
    process.stdout.write(
      text.replaceAll(`"${process.env.ROOT}/`, "\"").replace(/"[^"]*\/nargo\/github\.com\//g, "\"nargo/github.com/"),
    );
  ' "$1"
}

# Prints the manifest of an unpacked pin: the sha256 of each file, the class id of each contract artifact, and the kind
# of each package.
manifest() {
  # A file, not `node --input-type=module -e`: bb.js's WASM fallback starts workers that inherit node's flags, and
  # --input-type breaks them.
  cat >"$tmp/manifest.mjs" <<'JS'
    import { createHash } from "node:crypto";
    import { readdirSync, readFileSync } from "node:fs";
    import { createRequire } from "node:module";
    import path from "node:path";
    const require = createRequire(path.join(process.env.ROOT, "yarn-project/oxide-client/package.json"));
    const { loadContractArtifact } = await import(require.resolve("@aztec-labs/stdlib/abi"));
    const { getContractClassFromArtifact } = await import(require.resolve("@aztec-labs/stdlib/contract"));
    const dir = process.argv[2];
    const kinds = Object.fromEntries(process.env.KINDS.split(" ").map((entry) => entry.split(":")));
    const out = {};
    for (const pkg of readdirSync(dir).sort()) {
      for (const file of readdirSync(path.join(dir, pkg)).sort()) {
        const bytes = readFileSync(path.join(dir, pkg, file));
        const entry = { kind: kinds[pkg], sha256: createHash("sha256").update(bytes).digest("hex") };
        const json = file.endsWith(".json") ? JSON.parse(bytes.toString("utf8")) : undefined;
        if (json?.functions) {
          entry.classId = (await getContractClassFromArtifact(loadContractArtifact(json))).id.toString();
        }
        out[`${pkg}/${file}`] = entry;
      }
    }
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
JS
  ROOT="$ROOT" KINDS="${PINNED[*]}" node "$tmp/manifest.mjs" "$1"
}

built_artifacts() { find "$1/target" -maxdepth 1 -name '*.json' | sort; }

require_built() {
  [ -n "$(built_artifacts "$1")" ] || {
    echo "missing $1/target/*.json — build first: ./noir-projects/bootstrap.sh $1" >&2
    exit 1
  }
}

# Writes the pin of one package into an unpacked pin directory.
stage() {
  local pkg="$1" dir="$2" json
  require_built "$pkg"
  rm -rf "${dir:?}/$pkg"
  mkdir -p "$dir/$pkg"
  for json in $(built_artifacts "$pkg"); do
    relative_paths "$json" >"$dir/$pkg/$(basename "$json")"
  done
  # A circuit's pin needs its vk: its L1 verifier is generated from it.
  if grep -q '^type = "bin"' "$pkg/Nargo.toml"; then
    [ -f "$pkg/target/keys/vk" ] || {
      echo "missing $pkg/target/keys/vk — build first: ./noir-projects/bootstrap.sh $pkg" >&2
      exit 1
    }
    cp "$pkg/target/keys/vk" "$dir/$pkg/vk"
  fi
}

unpack() { mkdir -p "$1" && if [ -f "$ARCHIVE" ]; then "$TAR" -xzf "$ARCHIVE" -C "$1"; fi; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

pin() {
  local pkg
  unpack "$tmp/pin"
  for pkg in "$@"; do
    stage "$pkg" "$tmp/pin"
    echo "Pinned $pkg."
  done
  "$TAR" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode=u=rwX,go=rX --format=gnu \
    -C "$tmp/pin" -cf - . |
    gzip -9n >"$tmp/archive"
  manifest "$tmp/pin" >"$tmp/manifest"
  # Replaces the committed pair only once both are written.
  mv "$tmp/archive" "$ARCHIVE"
  mv "$tmp/manifest" "$MANIFEST"
}

check() {
  local pkg fail=0
  unpack "$tmp/pin"
  if ! cmp -s <(manifest "$tmp/pin") "$MANIFEST"; then
    echo "FAIL: $ARCHIVE does not match $MANIFEST (sha256 or class id)." >&2
    fail=1
  fi
  for pkg in "$@"; do
    stage "$pkg" "$tmp/built"
    if ! diff -rq "$tmp/built/$pkg" "$tmp/pin/$pkg" >&2; then
      echo "FAIL: what $pkg builds differs from its pin. Repin with ./noir-projects/pin.sh $pkg and commit." >&2
      fail=1
    fi
  done
  [ "$fail" -eq 0 ] || exit 1
  echo "Noir pins OK: $*."
}

mode=pin
if [ "${1:-}" = --check ]; then
  mode=check
  shift
fi
[ "$#" -gt 0 ] || set -- "${PACKAGES[@]}"
for pkg in "$@"; do
  [[ " ${PACKAGES[*]} " == *" $pkg "* ]] || {
    echo "Unknown package: $pkg (pinned packages: ${PACKAGES[*]})" >&2
    exit 1
  }
done
"$mode" "$@"
