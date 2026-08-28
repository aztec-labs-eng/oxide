#!/usr/bin/env bash
# Builds the noir projects in this directory. `build` iterates over every `*/Nargo.toml` and
# dispatches on the package `type`:
#   - contract : `aztec compile` (nargo + bb aztec_process + version stamp) — an L2 Aztec contract;
#                its artifact JSON is consumed by yarn-project codegen.
#   - bin      : `nargo compile` + `bb write_vk` → `<pkg>/target/keys/vk` — a circuit whose vk
#                l1-contracts/bootstrap.sh turns into a Solidity Honk verifier.
#   - lib      : skipped (compiled only as a dependency of the above).
#
# Usage:
#   ./bootstrap.sh                # build every noir package (default)
#   ./bootstrap.sh <package>      # build a single package by directory name (e.g. resolver_circuit)
#   ./bootstrap.sh format         # `nargo fmt` across every package
#   ./bootstrap.sh format --check # `nargo fmt --check` (CI mode, non-zero on diffs)
#   ./bootstrap.sh test           # `nargo test` across every package (launches a TXE oracle resolver)
#   ./bootstrap.sh clean          # `git clean -ffdx .` — nuke every untracked path under noir-projects/
#   ./bootstrap.sh clean-lite     # remove every package's target/ dir (no git)
set -euo pipefail

cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
YARN_NM="$ROOT/yarn-project/node_modules"

# The aztec-up toolchain release this repo builds with.
AZTEC_TOOLCHAIN_VERSION="5.2.0"

# Prefer aztec-nargo (Aztec toolchain); fall back to plain nargo for pure-noir circuits. require_nargo gates
# whichever binary wins on the pinned toolchain release.
NARGO="${NARGO:-$(command -v aztec-nargo || command -v nargo || true)}"
# bb comes from yarn-project's @aztec/bb.js so write_vk here and write_solidity_verifier in
# l1-contracts use the same version; fall back to a bb on PATH.
BB="${BB:-$([ -x "$YARN_NM/.bin/bb" ] && echo "$YARN_NM/.bin/bb" || command -v bb || true)}"
# aztec CLI for compiling Aztec contracts. Prefer the version pinned in yarn-project's node_modules;
# fall back to an `aztec` on PATH (the aztec-up toolchain).
AZTEC_CLI="$YARN_NM/@aztec/aztec/dest/bin/index.js"
AZTEC_BIN="${AZTEC:-$(command -v aztec || true)}"

require_nargo() {
  test -x "$NARGO" || { echo "aztec-nargo/nargo not found on PATH (install via 'aztec-up') or set NARGO=" >&2; exit 1; }
  # The compiled bytecode — and so every on-chain contract class id — follows the toolchain release, so a
  # drifted toolchain must fail here and never produce artifacts.
  local real_nargo
  real_nargo="$(readlink -f "$NARGO")"
  if [[ "$real_nargo" != *"/.aztec/versions/${AZTEC_TOOLCHAIN_VERSION}/"* ]]; then
    echo "aztec toolchain mismatch: $NARGO -> $real_nargo is not release ${AZTEC_TOOLCHAIN_VERSION}." >&2
    echo "Fix: aztec-up install ${AZTEC_TOOLCHAIN_VERSION} && aztec-up use ${AZTEC_TOOLCHAIN_VERSION}" >&2
    exit 1
  fi
}
require_bb() { test -x "$BB" || { echo "bb not found; run 'yarn install' in yarn-project/ (for @aztec/bb.js) or set BB=" >&2; exit 1; }; }
require_aztec() { [ -f "$AZTEC_CLI" ] || [ -x "$AZTEC_BIN" ] || { echo "aztec CLI not found; run 'yarn install' in yarn-project/ (for @aztec/aztec), install via 'aztec-up', or set AZTEC=" >&2; exit 1; }; }

# Reads the `type = "..."` field from a package's Nargo.toml (empty if absent).
pkg_type() { sed -n 's/^[[:space:]]*type[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$1/Nargo.toml" | head -1; }

# Compiles an Aztec contract. `aztec compile` shells out to nargo + bb, so it reads NARGO/BB from
# env when we drive the pinned node_modules CLI; the PATH `aztec` binary uses its own toolchain.
build_contract() {
  local name="$1"
  require_nargo
  require_aztec
  echo "==> aztec compile $name (contract)"
  (
    cd "$name"
    if [ -f "$AZTEC_CLI" ]; then
      NARGO="$NARGO" BB="$BB" node --no-warnings "$AZTEC_CLI" compile --silence-warnings --inliner-aggressiveness 0 --package "$name"
    else
      "$AZTEC_BIN" compile --silence-warnings --inliner-aggressiveness 0 --package "$name"
    fi
  )
}

# Compiles a pure-noir circuit and writes its EVM-targeted Honk vk (ultra_honk + keccak Fiat-Shamir,
# matching the Solidity verifier l1-contracts/bootstrap.sh generates from it).
build_circuit() {
  local name="$1"
  require_nargo
  require_bb
  echo "==> compile $name (circuit)"
  (
    cd "$name"
    "$NARGO" compile --silence-warnings --package "$name"

    json="target/$name.json"
    [ -f "$json" ] || { echo "Error: expected '$name/$json' was not produced." >&2; exit 1; }

    mkdir -p target/keys
    jq -r '.bytecode' "$json" | base64 -d | gunzip \
      | "$BB" write_vk --scheme ultra_honk --oracle_hash keccak -b - -o target/keys
    echo "Wrote $name/target/keys/vk"
  )
}

build_one() {
  local name="$1"
  [ -f "$name/Nargo.toml" ] || { echo "Unknown package: $name" >&2; exit 1; }
  case "$(pkg_type "$name")" in
    contract) build_contract "$name" ;;
    lib)      echo "==> skip $name (lib)" ;;
    *)        build_circuit "$name" ;;
  esac
}

require_parallel() {
  if command -v parallel >/dev/null && [[ "$(parallel --version 2>/dev/null)" == "GNU parallel "* ]]; then
    return
  fi
  echo "GNU Parallel not found; install it with 'apt install parallel' or 'brew install parallel'." >&2
  return 1
}

# Follow Aztec's cgroup-aware CPU detection for CI and local containers.
# https://github.com/AztecProtocol/aztec-packages/blob/next/ci3/source_stdlib
get_num_cpus() {
  if [ -f /sys/fs/cgroup/cpu.max ]; then
    read -r cpu_quota cpu_period < /sys/fs/cgroup/cpu.max
    if [[ "$cpu_quota" == "max" ]]; then
      nproc
    else
      echo $((cpu_quota / cpu_period))
    fi
  elif [[ "$(uname)" == "Darwin" ]]; then
    sysctl -n hw.ncpu
  else
    nproc
  fi
}

build() {
  local num_cpus jobs
  require_parallel
  num_cpus="$(get_num_cpus)"
  if [[ ! "$num_cpus" =~ ^[1-9][0-9]*$ ]]; then
    num_cpus=1
  fi

  # Follow Aztec's two-workstream build, capped by detected CPUs.
  # https://github.com/AztecProtocol/aztec-packages/blob/next/noir/bootstrap.sh
  jobs="${NOIR_BUILD_JOBS:-2}"
  if [[ ! "$jobs" =~ ^[1-9][0-9]*$ ]]; then
    echo "NOIR_BUILD_JOBS must be a positive integer" >&2
    return 1
  fi
  [ "$jobs" -le "$num_cpus" ] || jobs="$num_cpus"

  local projects=()
  for proj in */; do
    [ -f "$proj/Nargo.toml" ] || continue
    projects+=("${proj%/}")
  done

  # Package outputs are separate; shared tool caches provide their own locking.
  parallel --will-cite --tag --line-buffer --halt now,fail=1 -j "$jobs" "$PWD/bootstrap.sh" ::: "${projects[@]}"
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
  require_aztec

  # TXE `deploy` loads each contract's compiled artifact from its target/, produced by `aztec compile` (not by `nargo
  # test`). Build the contracts up front so a fresh clone (e.g. CI) has the artifacts before any test deploys them.
  # Doing full noir-project build here would be unnecessarily heavy so we compile just the contracts.
  for proj in */; do
    [ -f "$proj/Nargo.toml" ] || continue
    [ "$(pkg_type "${proj%/}")" = "contract" ] || continue
    build_contract "${proj%/}"
  done

  # Launch the stock @aztec/txe bin — yarn-project's install when present (matches yarn.lock), else
  # the aztec-up toolchain's (the CI noir job installs the toolchain but not yarn-project). Driven via
  # node like AZTEC_CLI above: the npm tarball ships the bin without an exec bit, and a `-x` check here
  # would silently fall back to the toolchain's TXE, whose version can drift from yarn.lock.
  export LOG_LEVEL="${LOG_LEVEL:-error}"
  local txe_cmd
  if [ -f "$YARN_NM/@aztec/txe/dest/bin/index.js" ]; then
    txe_cmd=(node --no-warnings "$YARN_NM/@aztec/txe/dest/bin/index.js")
  elif [ -x "$HOME/.aztec/current/node_modules/.bin/txe" ]; then
    txe_cmd=("$HOME/.aztec/current/node_modules/.bin/txe")
  else
    echo "@aztec/txe not found; run 'yarn install' in yarn-project/ or install the aztec toolchain via aztec-up" >&2
    exit 1
  fi
  TXE_PORT=8081 "${txe_cmd[@]}" &
  # Not `local`: the EXIT trap fires at global scope after this function returns, so a function-scoped
  # txe_pid would be unbound there under `set -u`.
  txe_pid=$!
  trap 'kill "${txe_pid:-}" &>/dev/null || true' EXIT
  while ! nc -z 127.0.0.1 8081 &>/dev/null; do sleep 0.2; done
  export NARGO_FOREIGN_CALL_TIMEOUT=300000

  local failed=()
  for proj in */; do
    [ -f "$proj/Nargo.toml" ] || continue
    echo "==> $NARGO test ($proj)"
    (cd "$proj" && "$NARGO" test --oracle-resolver http://127.0.0.1:8081 "$@") || failed+=("$proj")
  done
  [ "${#failed[@]}" -eq 0 ] || { echo "noir test failures in: ${failed[*]}" >&2; return 1; }
}

clean_lite() {
  echo "==> removing noir target/ dirs"
  rm -rf ./*/target
}

clean() {
  echo "==> git clean -ffdx . (untracked + ignored, scoped to noir-projects/)"
  git clean -ffdx .
}

cmd="${1:-all}"
shift || true

case "$cmd" in
  all|build)  build ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    # Treat the args as package directory names — build each in turn.
    for pkg in "$cmd" "$@"; do
      if [ -f "$pkg/Nargo.toml" ]; then
        build_one "$pkg"
      else
        echo "Unknown target: $pkg" >&2
        echo "Usage: $0 [all|<package>...|format [--check]|test|clean|clean-lite]" >&2
        exit 1
      fi
    done
    ;;
esac
