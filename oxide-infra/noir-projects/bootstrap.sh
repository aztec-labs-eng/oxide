#!/usr/bin/env bash
# Build the noir projects in this directory. Each target iterates over every `*/Nargo.toml`
# and dispatches on the package `type`:
#   - contract : `aztec compile` (nargo + bb aztec_process + version stamp) — an L2 Aztec contract;
#                its artifact JSON is consumed by yarn-project codegen.
#   - bin      : `nargo compile` + `bb write_vk` → `<pkg>/target/keys/vk` — a circuit whose vk
#                shared-l1/bootstrap.sh turns into a Solidity Honk verifier.
#   - lib      : skipped (compiled only as a dependency of the above).
#
# Usage:
#   ./bootstrap.sh                # build every noir package (default)
#   ./bootstrap.sh format         # `nargo fmt` across every package
#   ./bootstrap.sh format --check # `nargo fmt --check` (CI mode, non-zero on diffs)
#   ./bootstrap.sh test           # `nargo test` across every package
#   ./bootstrap.sh clean-lite     # remove each package's target/ dir
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"

# Prefer aztec-nargo (Aztec toolchain); fall back to plain nargo for pure-noir circuits.
NARGO="${NARGO:-$(command -v aztec-nargo || command -v nargo || true)}"
# bb is pinned via shared-l1's @aztec/bb.js so write_vk here and write_solidity_verifier in
# shared-l1 use the same version; fall back to a bb on PATH.
BB="${BB:-$([ -x "$ROOT/shared-l1/node_modules/.bin/bb" ] && echo "$ROOT/shared-l1/node_modules/.bin/bb" || command -v bb || true)}"
# aztec CLI for compiling Aztec contracts. Prefer the version pinned in yarn-project's
# node_modules; fall back to an `aztec` on PATH (the aztec-up toolchain).
AZTEC_CLI_JS="$ROOT/yarn-project/node_modules/@aztec/aztec/dest/bin/index.js"
AZTEC_BIN="${AZTEC:-$(command -v aztec || true)}"

require_nargo() { test -x "$NARGO" || { echo "aztec-nargo/nargo not found on PATH (install via 'aztec-up') or set NARGO=" >&2; exit 1; }; }
require_bb() { test -x "$BB" || { echo "bb not found; run 'yarn install' in shared-l1/ (for @aztec/bb.js) or set BB=" >&2; exit 1; }; }
require_aztec() { [ -f "$AZTEC_CLI_JS" ] || [ -x "$AZTEC_BIN" ] || { echo "aztec CLI not found; run 'yarn install' in yarn-project/ (for @aztec/aztec), install via 'aztec-up', or set AZTEC=" >&2; exit 1; }; }

# Reads the `type = "..."` field from a package's Nargo.toml (empty if absent).
pkg_type() { sed -n 's/^[[:space:]]*type[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$1/Nargo.toml" | head -1; }

# Compiles an Aztec contract. `aztec compile` shells out to nargo + bb, so it reads NARGO/BB from
# env when we drive the pinned node_modules CLI; the PATH `aztec` binary uses its own toolchain.
build_contract() {
  local name="$1"
  require_aztec
  echo "==> aztec compile $name (contract)"
  (
    cd "$name"
    if [ -f "$AZTEC_CLI_JS" ]; then
      NARGO="$NARGO" BB="$BB" node --no-warnings "$AZTEC_CLI_JS" compile --silence-warnings --inliner-aggressiveness 0 --package "$name"
    else
      "$AZTEC_BIN" compile --silence-warnings --inliner-aggressiveness 0 --package "$name"
    fi
  )
}

# Compiles a pure-noir circuit and writes its EVM-targeted Honk vk (ultra_honk + keccak
# Fiat-Shamir, matching the Solidity verifier shared-l1 generates from it).
build_circuit() {
  local name="$1"
  require_nargo
  require_bb
  echo "==> compile $name (circuit)"
  (
    cd "$name"
    "$NARGO" compile --silence-warnings

    json="target/$name.json"
    [ -f "$json" ] || { echo "Error: expected '$name/$json' was not produced." >&2; exit 1; }

    mkdir -p target/keys
    jq -r '.bytecode' "$json" | base64 -d | gunzip \
      | "$BB" write_vk --scheme ultra_honk --oracle_hash keccak -b - -o target/keys
    echo "Wrote $name/target/keys/vk"
  )
}

build() {
  for proj in */; do
    [ -f "$proj/Nargo.toml" ] || continue
    local name; name="${proj%/}"
    case "$(pkg_type "$proj")" in
      contract) build_contract "$name" ;;
      lib)      echo "==> skip $name (lib)" ;;
      *)        build_circuit "$name" ;;
    esac
  done
}

format() {
  require_nargo
  local arg=""; [ "${1:-}" = "--check" ] && arg="--check"
  for proj in */; do
    [ -f "$proj/Nargo.toml" ] || continue
    (cd "$proj" && "$NARGO" fmt $arg)
  done
}

test_cmd() {
  require_nargo
  local failed=()
  for proj in */; do
    [ -f "$proj/Nargo.toml" ] || continue
    [ "$(pkg_type "$proj")" = "lib" ] && continue
    echo "==> test $proj"
    (cd "$proj" && "$NARGO" test "$@") || failed+=("$proj")
  done
  [ "${#failed[@]}" -eq 0 ] || { echo "noir test failures in: ${failed[*]}" >&2; return 1; }
}

clean_lite() {
  echo "==> removing noir target/ dirs"
  rm -rf ./*/target
}

cmd="${1:-all}"
shift || true
case "$cmd" in
  all|build)  build ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown target: $cmd" >&2
    echo "Usage: $0 [all|build|format [--check]|test|clean-lite]" >&2
    exit 1
    ;;
esac
