#!/usr/bin/env bash
# Builds the L1 contracts and (re)generates the three escape-door Solidity verifiers
# (frozen-notes-escape-door + frozen-message-escape-door + unprocessed-message-escape-door).
#
# Usage:
#   ./bootstrap.sh                # generate + build (default)
#   ./bootstrap.sh build          # forge build only
#   ./bootstrap.sh generate       # regenerate src/oxide/generated/*EscapeDoorVerifier.sol only
#   ./bootstrap.sh format         # `forge fmt` — apply the [fmt] config in foundry.toml
#   ./bootstrap.sh format --check # `forge fmt --check` — exits non-zero if anything is unformatted
#   ./bootstrap.sh test           # `forge test` — runs every Solidity test under test/
#   ./bootstrap.sh clean          # `git clean -ffdx .` — nuke every untracked path under l1-contracts/
#   ./bootstrap.sh clean-lite     # remove forge artifacts + generated verifiers (no git, no submodules)
set -euo pipefail

cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
NM="$PWD/node_modules"

# @aztec/l1-artifacts (Solidity sources + transitive OZ/forge-std) and @aztec/bb.js
# (provides ./node_modules/.bin/bb) are declared in package.json and pulled in via
# `yarn install`. Always invoked: yarn itself short-circuits warm runs and re-resolves
# when package.json and yarn.lock drift.
echo "==> yarn install (populating node_modules for @aztec/l1-artifacts + bb)"
yarn install

build() {
  # The parent build skips lib/nitro-validator/** (see foundry.toml), but the realNitro
  # test loads its compiled artifacts at runtime via deployCode("lib/nitro-validator/out/...").
  # We have to build the submodule separately to populate that out/ directory. Forge
  # short-circuits when sources haven't changed, so this is a no-op on warm runs.
  echo "==> forge build (lib/nitro-validator)"
  (cd lib/nitro-validator && forge build)

  echo "==> forge build"
  forge build
}

# Generates a Solidity verifier for one escape-door circuit from the vk produced
# by `noir-projects/bootstrap.sh`. Args:
#   $1 - vk path (under noir-projects/<pkg>/target/keys/vk)
#   $2 - output Solidity path (under src/oxide/generated/)
#   $3 - human-readable label used in echoes
#
# Each generated file is fully self-contained (its own libraries + abstract
# BaseHonkVerifier + concrete `HonkVerifier` contract). The `HonkVerifier`
# contract exposes `verify(bytes proof, bytes32[] publicInputs) -> bool` and
# is what `TEEPortal` is wired against (one for each escape route).
generate_verifier() {
  local VK="$1"
  local OUT="$2"
  local LABEL="$3"
  local BB="${BB:-$NM/.bin/bb}"

  test -x "$BB" || { echo "bb not found at $BB; run 'yarn install' in l1-contracts/ first" >&2; exit 1; }

  if [ ! -f "$VK" ]; then
    echo "Error: vk not found at $VK." >&2
    echo "Run noir-projects/bootstrap.sh first to produce the $LABEL vk." >&2
    exit 1
  fi

  mkdir -p "$(dirname "$OUT")"

  # Standard recipe for an EVM-targeted Honk verifier:
  #   --scheme ultra_honk    Matches the scheme used to write the vk.
  #   --disable_zk           No need to hide the proof from the verifier on-chain;
  #                          dropping zk shrinks the proof and the gas cost.
  echo "==> Generating $LABEL ($OUT)"
  "$BB" write_solidity_verifier --scheme ultra_honk --disable_zk -k "$VK" -o "$OUT"

  echo "Wrote $OUT"
}

generate() {
  generate_verifier \
    "${FROZEN_NOTES_ESCAPE_DOOR_VK:-$ROOT/noir-projects/frozen_notes_escape_door/target/keys/vk}" \
    src/oxide/generated/FrozenNotesEscapeDoorVerifier.sol \
    FrozenNotesEscapeDoorVerifier
  generate_verifier \
    "${FROZEN_MESSAGE_ESCAPE_DOOR_VK:-$ROOT/noir-projects/frozen_message_escape_door/target/keys/vk}" \
    src/oxide/generated/FrozenMessageEscapeDoorVerifier.sol \
    FrozenMessageEscapeDoorVerifier
  generate_verifier \
    "${UNPROCESSED_MESSAGE_ESCAPE_DOOR_VK:-$ROOT/noir-projects/unprocessed_message_escape_door/target/keys/vk}" \
    src/oxide/generated/UnprocessedMessageEscapeDoorVerifier.sol \
    UnprocessedMessageEscapeDoorVerifier
}

# Runs `forge fmt` against this package. The `[fmt]` block in `foundry.toml` (2-space indent,
# 120-char wrap, ignore `**/generated/**/*.sol`) is what governs the output. Pass `--check` to
# fail without writing — the same shape `yarn-project/bootstrap.sh format` exposes for CI.
format() {
  if [ "${1:-}" = "--check" ]; then
    echo "==> forge fmt --check"
    forge fmt --check
  else
    echo "==> forge fmt"
    forge fmt
  fi
}

# Runs the full Solidity test suite. `forge test` resolves test paths via foundry.toml.
test_cmd() {
  echo "==> forge test"
  forge test "$@"
}

clean_lite() {
  echo "==> Cleaning forge artifacts + generated verifiers"
  rm -rf out cache src/oxide/generated
}

clean() {
  echo "==> git clean -ffdx . (untracked + ignored, scoped to l1-contracts/)"
  git clean -ffdx .
}

cmd="${1:-all}"
shift || true

case "$cmd" in
  all)        generate; build ;;
  build)      build ;;
  generate)   generate ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown target: $cmd" >&2
    echo "Usage: $0 [all|build|generate|format [--check]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
