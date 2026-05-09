#!/usr/bin/env bash
# Top-level bootstrap. Subcommands:
#   ./bootstrap.sh             — full setup: submodule init + per-subdir bootstrap (incl. yarn install + TS build)
#   ./bootstrap.sh format         — fan out format to noir-projects (`nargo fmt`), l1-contracts
#                                   (`forge fmt`), yarn-project (`prettier`). Writes in place.
#   ./bootstrap.sh format --check — same fan-out, check-only (CI mode, exits non-zero on diffs).
#   ./bootstrap.sh clean       — `git clean -ffdx`: nuke everything not tracked by git, including
#                                node_modules/, dest/, foundry's out/, and contents inside
#                                submodules. Heavy hammer — recovers ~zero state.
#   ./bootstrap.sh clean-lite  — fan out clean to noir-projects, l1-contracts, yarn-project. Wipes
#                                build artifacts (dest/, out/, generated/) but keeps node_modules/
#                                and submodule contents — much faster to recover from.
set -euo pipefail
cd "$(dirname "$0")"

build() {
  if [ ! -f aztec_packages/bootstrap.sh ]; then
    git submodule update --init --recursive aztec_packages
  fi
  if [ ! -f l1-contracts/lib/nitro-validator/foundry.toml ]; then
    git submodule update --init --recursive l1-contracts/lib/nitro-validator
  fi

  # Submodule bootstrap is a no-op when already up to date.
  (cd aztec_packages && ./bootstrap.sh)

  ./noir-projects/bootstrap.sh
  ./l1-contracts/bootstrap.sh
  # yarn-project's bootstrap owns `yarn install` + relink + codegen + workspace build.
  (cd yarn-project && ./bootstrap.sh)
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

# Reverses `build` build outputs only — fans out to each subdir's `clean`. Does NOT touch
# `aztec_packages/` (submodule with its own lifecycle) and does NOT remove
# `yarn-project/node_modules` (a `yarn install` artifact, separate concern). Use this for fast
# iteration when you want to re-trigger codegen / re-build without paying for `yarn install` and
# the submodule rebuild.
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

cmd="${1:-}"
shift || true

case "$cmd" in
  "")         build ;;
  format)     format "$@" ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [format [--check]|clean|clean-lite]" >&2
    exit 1
    ;;
esac
