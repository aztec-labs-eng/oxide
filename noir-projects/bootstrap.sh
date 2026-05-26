#!/usr/bin/env bash
# Builds the noir projects in this directory.
#
# Usage:
#   ./bootstrap.sh                              # build everything (default)
#   ./bootstrap.sh contract                     # build asserted_token_contract only
#   ./bootstrap.sh escape_door                  # build every escape-door circuit (frozen-notes + frozen-message + unprocessed-message)
#   ./bootstrap.sh frozen_notes_escape_door     # build frozen_notes_escape_door only
#   ./bootstrap.sh frozen_message_escape_door # build frozen_message_escape_door only
#   ./bootstrap.sh unprocessed_message_escape_door # build unprocessed_message_escape_door only
#   ./bootstrap.sh format                       # `nargo fmt` across every noir project
#   ./bootstrap.sh format --check               # `nargo fmt --check` (CI mode, exits non-zero on diffs)
#   ./bootstrap.sh test                         # `aztec-nargo test` across every noir project
#   ./bootstrap.sh clean                        # `git clean -ffdx .` — nuke every untracked path under noir-projects/
#   ./bootstrap.sh clean-lite                   # remove every project's target/ dir (no git)
set -euo pipefail

cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
YARN_NM="$ROOT/yarn-project/node_modules"
NARGO="${NARGO:-$(command -v aztec-nargo || true)}"
BB="${BB:-$YARN_NM/.bin/bb}"
AZTEC_CLI="$YARN_NM/@aztec/aztec/dest/bin/index.js"

test -x "$NARGO" || { echo "aztec-nargo not found on PATH; install via 'aztec-up' (https://install.aztec.network) or set NARGO=" >&2; exit 1; }
test -x "$BB" || { echo "bb not found at $BB; run 'yarn install' in yarn-project/ first" >&2; exit 1; }
test -f "$AZTEC_CLI" || { echo "aztec CLI not found at $AZTEC_CLI; run 'yarn install' in yarn-project/ first" >&2; exit 1; }

# `aztec compile` reads NARGO and BB from env (see aztec/src/cli/cmds/compile.ts), then runs
# `nargo compile`, `bb aztec_process`, and stamps `aztec_version` into the artifact JSON.
export NARGO BB

build_contract() {
  echo "==> Building asserted_token_contract"
  (
    cd asserted_token_contract
    node --no-warnings "$AZTEC_CLI" compile --silence-warnings --inliner-aggressiveness 0 --package asserted_token_contract
  )
}

# Compiles a pure-noir escape-door circuit and generates a vk suitable for the
# on-chain Solidity verifier (keccak oracle hash).
#
# Args: $1 = noir package name (directory name + Nargo.toml `name`).
#
# Outputs (under <package>/):
#   target/<package>.json                    - compiled circuit (ACIR + bytecode)
#   target/keys/vk                           - raw vk bytes, fed to bb write_solidity_verifier
#   target/keys/vk_hash                      - vk hash (sanity check)
build_escape_door_circuit() {
  local PKG="$1"
  echo "==> Building $PKG"
  (
    cd "$PKG"
    "$NARGO" compile --silence-warnings --package "$PKG"

    JSON="target/$PKG.json"
    if [ ! -f "$JSON" ]; then
      echo "Error: expected '$JSON' was not produced." >&2
      exit 1
    fi

    # Standard recipe for an EVM-targeted Honk verifier:
    #   --scheme ultra_honk    Honk is the scheme bb's Solidity backend supports.
    #   --oracle_hash keccak   Use keccak for Fiat-Shamir; the Solidity verifier
    #                          does the same, so vk and proof must be generated
    #                          with the same hash. (default is poseidon)
    VK_DIR=target/keys
    mkdir -p "$VK_DIR"
    jq -r '.bytecode' "$JSON" \
      | base64 -d \
      | gunzip \
      | "$BB" write_vk --scheme ultra_honk --oracle_hash keccak -b - -o "$VK_DIR"

    echo "Wrote $VK_DIR/vk"
  )
}

build_frozen_notes_escape_door() {
  build_escape_door_circuit frozen_notes_escape_door
}

build_frozen_message_escape_door() {
  build_escape_door_circuit frozen_message_escape_door
}

build_unprocessed_message_escape_door() {
  build_escape_door_circuit unprocessed_message_escape_door
}

# Runs `nargo fmt` across every noir project alongside this script. Pass `--check` for CI mode
# (exits non-zero on diffs without writing).
format() {
  local arg=""
  if [ "${1:-}" = "--check" ]; then
    arg="--check"
  fi
  echo "==> $NARGO fmt $arg"
  for proj in */; do
    if [ -f "$proj/Nargo.toml" ]; then
      (cd "$proj" && "$NARGO" fmt $arg)
    fi
  done
}

# Fans `aztec-nargo test` out across every package alongside this script. Continues across
# packages on failure so one circuit's broken test doesn't hide failures in the others, then
# exits non-zero if any package failed.
test_cmd() {
  local failed=()
  for proj in */; do
    if [ -f "$proj/Nargo.toml" ]; then
      echo "==> $NARGO test ($proj)"
      if ! (cd "$proj" && "$NARGO" test "$@"); then
        failed+=("$proj")
      fi
    fi
  done
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "noir test failures in: ${failed[*]}" >&2
    return 1
  fi
}

clean_lite() {
  echo "==> Cleaning noir target/ dirs"
  # Each project's nargo build output lives under its own `target/`. The glob keeps the script
  # in sync with however many projects sit alongside.
  rm -rf ./*/target
}

clean() {
  echo "==> git clean -ffdx . (untracked + ignored, scoped to noir-projects/)"
  git clean -ffdx .
}

cmd="${1:-all}"
shift || true

build_escape_door() {
  build_frozen_notes_escape_door
  build_frozen_message_escape_door
  build_unprocessed_message_escape_door
}

case "$cmd" in
  all)                            build_contract; build_escape_door ;;
  contract)                       build_contract ;;
  escape_door)                    build_escape_door ;;
  frozen_notes_escape_door)       build_frozen_notes_escape_door ;;
  frozen_message_escape_door)     build_frozen_message_escape_door ;;
  unprocessed_message_escape_door) build_unprocessed_message_escape_door ;;
  format)                         format "$@" ;;
  test)                           test_cmd "$@" ;;
  clean)                          clean ;;
  clean-lite)                     clean_lite ;;
  *)
    echo "Unknown target: $cmd" >&2
    echo "Usage: $0 [all|contract|escape_door|frozen_notes_escape_door|frozen_message_escape_door|unprocessed_message_escape_door|format [--check]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
