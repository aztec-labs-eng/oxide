#!/usr/bin/env bash
# Build the shared, version-independent L1 contracts (token, cert manager,
# validator) deployed by scripts/shared-l1.sh.
#
# Usage:
#   ./bootstrap.sh                # deps + generate verifier(s) + build (default)
#   ./bootstrap.sh build          # forge build only
#   ./bootstrap.sh deps           # submodule init + yarn install only
#   ./bootstrap.sh generate       # regenerate src/registry/generated/*Verifier.sol from noir vk(s)
#   ./bootstrap.sh format         # `forge fmt`
#   ./bootstrap.sh format --check # `forge fmt --check` — exits non-zero if unformatted
#   ./bootstrap.sh test           # `forge test` — runs every Solidity test under test/
#   ./bootstrap.sh clean-lite     # remove forge artifacts (out/ cache/)
set -euo pipefail

cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
NM="$PWD/node_modules"

deps() {
  # The nitro-validator submodule provides the @nitro-validator/* primitives the
  # forked CertManager / NitroValidator import, and its nested solidity-lib
  # provides the @solarity/* sources. --recursive pulls the nested submodule.
  echo "==> git submodule update --init --recursive lib/nitro-validator"
  git submodule update --init --recursive lib/nitro-validator

  # @aztec/l1-artifacts supplies @aztec/mock/TestERC20.sol (OxideTestERC20's base) plus its
  # transitive OpenZeppelin + forge-std; @aztec/bb.js provides bb for verifier generation.
  echo "==> yarn install"
  corepack enable
  yarn install
}

# Generates a self-contained Solidity Honk verifier from a circuit vk produced by
# noir-projects/bootstrap.sh. Args: $1 vk path, $2 output .sol path, $3 label.
# The generated `HonkVerifier` exposes `verify(bytes proof, bytes32[] publicInputs) -> bool`
# — the @aztec IVerifier the Registry is wired against.
generate_verifier() {
  local VK="$1"
  local OUT="$2"
  local LABEL="$3"
  local BB="${BB:-$NM/.bin/bb}"

  test -x "$BB" || { echo "bb not found at $BB; run 'yarn install' in shared-l1/ first" >&2; exit 1; }
  if [ ! -f "$VK" ]; then
    echo "Error: vk not found at $VK." >&2
    echo "Run noir-projects/bootstrap.sh first to produce the $LABEL vk." >&2
    exit 1
  fi

  mkdir -p "$(dirname "$OUT")"
  # --scheme ultra_honk matches the vk; --disable_zk shrinks the proof + gas (no need to hide
  # the proof from an on-chain verifier).
  echo "==> Generating $LABEL ($OUT)"
  "$BB" write_solidity_verifier --scheme ultra_honk --disable_zk -k "$VK" -o "$OUT"
  echo "Wrote $OUT"
}

generate() {
  generate_verifier \
    "${RESOLVER_VK:-$ROOT/noir-projects/resolver_circuit/target/keys/vk}" \
    src/registry/generated/ResolverVerifier.sol \
    ResolverVerifier
}

build() {
  echo "==> forge build"
  forge build
}

format() {
  if [ "${1:-}" = "--check" ]; then
    echo "==> forge fmt --check"
    forge fmt --check
  else
    echo "==> forge fmt"
    forge fmt
  fi
}

test_cmd() {
  echo "==> forge test"
  forge test "$@"
}

clean_lite() {
  echo "==> Cleaning forge artifacts + generated verifiers (out/ cache/ src/registry/generated/)"
  rm -rf out cache src/registry/generated
}

cmd="${1:-all}"
shift || true

case "$cmd" in
  all)        deps; generate; build ;;
  deps)       deps ;;
  generate)   generate ;;
  build)      build ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown target: $cmd" >&2
    echo "Usage: $0 [all|deps|generate|build|format [--check]|test|clean-lite]" >&2
    exit 1
    ;;
esac
