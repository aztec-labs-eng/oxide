#!/usr/bin/env bash
# Writes the ABI and the creation bytecode of the third-party contracts that the ai_call sandbox deploys and that are
# not in l1-contracts/node_modules. Each output is {"abi", "bytecode": {"object"}}, from a pinned npm release.
# Permit2 and Morpho Blue ship only source, so this script compiles them with their own solc and settings.
#
#   ./build.sh            (needs npm, aztec-forge or forge, and network access for npm and solc)
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
L1=$(cd "$HERE/../../../../.." && pwd)
FORGE=$(command -v aztec-forge || command -v forge)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

unpack() {
  (cd "$WORK" && npm pack --silent "$1" > /dev/null)
  mkdir -p "$WORK/$2"
  tar xzf "$WORK"/$3 -C "$WORK/$2"
}

# trim <source json> <output name>
trim() {
  node -e '
    const json = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const raw = json.bytecode.object ?? json.bytecode;
    const object = raw.startsWith("0x") ? raw : `0x${raw}`;
    require("fs").writeFileSync(process.argv[2], JSON.stringify({ abi: json.abi, bytecode: { object } }) + "\n");
  ' "$1" "$HERE/$2.json"
}

unpack @uniswap/v2-periphery@1.1.0-beta.0 v2-periphery 'uniswap-v2-periphery-*.tgz'
trim "$WORK/v2-periphery/package/build/UniswapV2Router02.json" UniswapV2Router02
trim "$WORK/v2-periphery/package/build/WETH9.json" WETH9

unpack @uniswap/merkle-distributor@1.0.1 merkle-distributor 'uniswap-merkle-distributor-*.tgz'
trim "$WORK/merkle-distributor/package/build/MerkleDistributor.json" MerkleDistributor

# Permit2 at the commit that @uniswap/v4-periphery 1.0.3 pins, with Permit2's own foundry.toml settings.
PERMIT2="$L1/node_modules/@uniswap/v4-periphery/lib/permit2"
mkdir -p "$WORK/permit2"
cp -r "$PERMIT2/src" "$WORK/permit2/src"
(cd "$WORK/permit2" && "$FORGE" build --root . --contracts src --lib-paths "$PERMIT2/lib" \
  --remappings "solmate/=$PERMIT2/lib/solmate/" --use 0.8.17 --via-ir --optimize --optimizer-runs 1000000 \
  --out out --skip test > /dev/null)
trim "$WORK/permit2/out/Permit2.sol/Permit2.json" Permit2

# Morpho Blue with its build profile: solc 0.8.19, via-ir, 999999 optimizer runs.
unpack @morpho-org/morpho-blue@1.0.0 morpho-blue 'morpho-org-morpho-blue-*.tgz'
(cd "$WORK/morpho-blue/package" && "$FORGE" build --root . --contracts src --use 0.8.19 --via-ir --optimize \
  --optimizer-runs 999999 --out out > /dev/null)
trim "$WORK/morpho-blue/package/out/Morpho.sol/Morpho.json" MorphoBlue
trim "$WORK/morpho-blue/package/out/OracleMock.sol/OracleMock.json" MorphoOracleMock
trim "$WORK/morpho-blue/package/out/IrmMock.sol/IrmMock.json" MorphoIrmMock
