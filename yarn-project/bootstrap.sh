#!/usr/bin/env bash
# Builds the three @oxide/* workspaces (tee, scripts, end-to-end-oxide) and regenerates
# the typed contract bindings under end-to-end-oxide/artifacts/ from the compiled noir
# JSON. Run noir-projects/bootstrap.sh first if the contract source has changed.
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
BUILDER_CLI="$ROOT/aztec_packages/yarn-project/builder/dest/bin/cli.js"
CONTRACT_JSON="$ROOT/noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json"
TS_ARTIFACTS_DIR="end-to-end-oxide/artifacts"

if [ ! -f "$BUILDER_CLI" ]; then
  echo "aztec-builder not built; bootstrap aztec_packages first" >&2
  exit 1
fi
if [ ! -f "$CONTRACT_JSON" ]; then
  echo "asserted_token_contract JSON not found; run noir-projects/bootstrap.sh first" >&2
  exit 1
fi

# `oxide_poc/yarn-project` and `aztec_packages/yarn-project` are independent yarn
# workspace roots, so each gets its own copy of `viem`/`abitype` even though they
# resolve to the same package@version. TypeScript identifies types by file path,
# so `getContract` from our viem and an `l1Client` typed by aztec_packages's viem
# are treated as incompatible. Repointing our copies at the aztec_packages copies
# unifies the paths. Idempotent — re-run after every `yarn install`.
echo "→ Aligning viem/abitype with aztec_packages to dedupe TypeScript types"
relink() {
  local link_path="node_modules/$1" target="$2"
  if [ -L "$link_path" ]; then
    return  # already a symlink — assume it points where we want
  fi
  rm -rf "$link_path"
  ln -s "$target" "$link_path"
}
relink viem    "../../aztec_packages/yarn-project/node_modules/viem"
relink abitype "../../aztec_packages/yarn-project/node_modules/viem/node_modules/abitype"

echo "→ Regenerating typed contract bindings under $TS_ARTIFACTS_DIR"
# Run codegen from inside the artifacts dir so the codegenCache.json file lands there.
(cd "$TS_ARTIFACTS_DIR" && node "$BUILDER_CLI" codegen "$CONTRACT_JSON" -o . -f)

echo "→ Building @oxide/tee, @oxide/scripts, @oxide/end-to-end"
yarn workspaces foreach -At --include '@oxide/*' run build