#!/usr/bin/env bash
# Top-level bootstrap. Subcommands:
#   ./bootstrap.sh             — full setup: submodule init + per-subdir bootstrap (incl. yarn install + TS build)
#   ./bootstrap.sh format         — fan out format to noir-projects (`aztec-nargo fmt`), l1-contracts
#                                   (`aztec-forge fmt`), yarn-project (`prettier`). Writes in place.
#   ./bootstrap.sh format --check — same fan-out, check-only (CI mode, exits non-zero on diffs).
#   ./bootstrap.sh test        — fan out tests to noir-projects (`aztec-nargo test`), l1-contracts
#                                (`aztec-forge test`), and yarn-project (jest in every @oxide workspace
#                                that defines a `test` script). Excludes @oxide/end-to-end — those
#                                tests run via `(cd yarn-project && yarn workspace @oxide/end-to-end run test:e2e <suite>)`.
#   ./bootstrap.sh clean       — `git clean -ffdx`: nuke everything not tracked by git, including
#                                node_modules/, dest/, foundry's out/, and contents inside
#                                submodules. Heavy hammer — recovers ~zero state.
#   ./bootstrap.sh clean-lite  — fan out clean to noir-projects, l1-contracts, yarn-project. Wipes
#                                build artifacts (dest/, out/, generated/) but keeps node_modules/
#                                and submodule contents — much faster to recover from.
set -euo pipefail
cd "$(dirname "$0")"

build() {
  # l1-contracts resolves the nitro-validator primitives + solarity ECDSA384 from the submodule
  # under l1-contracts/lib, so init that one before any forge build.
  if [ ! -f l1-contracts/lib/nitro-validator/foundry.toml ]; then
    git submodule update --init --recursive l1-contracts/lib/nitro-validator
  fi

  # `yarn install` first: yarn-project's bootstrap at the end (codegen + workspace build) needs node_modules
  # once the contract JSON exists. l1-contracts has its own package.json + node_modules (for
  # @aztec-foundation/l1-artifacts and @aztec-foundation/bb.js), so its bootstrap is self-contained. CI sets NODE_MODULES_CACHE_HIT when it
  # restored node_modules from a cache keyed on every manifest and lockfile: the trees are then what `yarn install`
  # would produce, and the install would only re-download every package in its fetch step.
  if [ "${NODE_MODULES_CACHE_HIT:-false}" != "true" ]; then
    (cd yarn-project && corepack enable && yarn install)
  fi
  if [ "${NOIR_BUILD_CACHE_HIT:-false}" != "true" ]; then
    ./noir-projects/bootstrap.sh
  fi
  ./l1-contracts/bootstrap.sh
  (cd yarn-project && ./bootstrap.sh build --skip-install)
}

deps() {
  git submodule update --init --recursive l1-contracts/lib/nitro-validator
  (cd l1-contracts && corepack enable && yarn install)
  (cd yarn-project && corepack enable && yarn install)
}

lint() {
  (cd yarn-project && ./bootstrap.sh lint "$@")
}

# Hard reset to a state equivalent to a fresh `git clone`. Removes every untracked path,
# including ignored ones (`-x`), directories (`-d`), nested git repos / submodules (`-ff`).
# Re-running `./bootstrap.sh` afterwards is the only way back.
clean() {
  echo "WARNING: This will erase *all* untracked files, including hooks and submodules."
  echo -n "Continue? [y/n] "
  read user_input
  if [[ ! "$user_input" =~ ^[yY](es)?$ ]]; then
    echo "Exiting without cleaning"
    exit 1
  fi

  # Remove submodules.
  rm -rf .git/modules/*
  for submodule in $(git config --file .gitmodules --get-regexp path | awk '{print $2}'); do
    rm -rf $submodule
  done

  # Remove all untracked files, directories, nested repos, and .gitignore files.
  git clean -ffdx
}

# Reverses `build` build outputs only — fans out to each subdir's `clean`. Does NOT remove
# `yarn-project/node_modules` (a `yarn install` artifact, separate concern). Use this for fast
# iteration when you want to re-trigger codegen / re-build without paying for `yarn install`.
clean_lite() {
  ./noir-projects/bootstrap.sh clean-lite
  ./l1-contracts/bootstrap.sh clean-lite
  (cd yarn-project && ./bootstrap.sh clean-lite)
}

# Fans out to each subdir's `format` target. Forwards extra args (`--check`, etc.) verbatim so a
# single `./bootstrap.sh format --check` runs every formatter in CI-friendly mode.
format() {
  ./noir-projects/bootstrap.sh format "$@"
  ./l1-contracts/bootstrap.sh format "$@"
  (cd yarn-project && ./bootstrap.sh format "$@")
}

# Fans out to each subdir's `test` target. Excludes the e2e jest suite (see CLI banner) — those
# tests need a per-file anvil/sandbox lifecycle and live behind
# `(cd yarn-project && yarn workspace @oxide/end-to-end run test:e2e)`. Runs each subdir even if an earlier one
# fails so a single broken suite doesn't hide the rest, then exits non-zero if any subdir failed.
test_cmd() {
  local failed=()
  ./noir-projects/bootstrap.sh test "$@"               || failed+=("noir-projects")
  ./l1-contracts/bootstrap.sh test "$@"                || failed+=("l1-contracts")
  (cd yarn-project && ./bootstrap.sh test "$@")        || failed+=("yarn-project")
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "test failures in: ${failed[*]}" >&2
    return 1
  fi
}

cmd="${1:-}"
shift || true

case "$cmd" in
  "")         build ;;
  deps)       deps ;;
  format)     format "$@" ;;
  lint)       lint "$@" ;;
  test)       test_cmd "$@" ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [deps|format [--check]|lint [<package-dir>...]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
