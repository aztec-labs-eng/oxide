#!/usr/bin/env bash
# Top-level bootstrap. Subcommands:
#   ./bootstrap.sh             — full setup: submodule init + per-subdir bootstrap (incl. yarn install + TS build)
#   ./bootstrap.sh format         — fan out format to noir-projects (`nargo fmt`), l1-contracts
#                                   (`forge fmt`), yarn-project (`prettier`). Writes in place.
#   ./bootstrap.sh format --check — same fan-out, check-only (CI mode, exits non-zero on diffs).
#   ./bootstrap.sh test        — fan out tests to noir-projects (`aztec-nargo test`), l1-contracts
#                                (`forge test`), and yarn-project (jest in every @oxide workspace
#                                that defines a `test` script). Excludes @oxide/end-to-end — those
#                                tests run via `yarn-project/end-to-end-oxide/scripts/run_e2e_serial.sh`.
#   ./bootstrap.sh clean       — `git clean -ffdx`: nuke everything not tracked by git, including
#                                node_modules/, dest/, foundry's out/, and contents inside
#                                submodules. Heavy hammer — recovers ~zero state.
#   ./bootstrap.sh clean-lite  — fan out clean to noir-projects, l1-contracts, yarn-project. Wipes
#                                build artifacts (dest/, out/, generated/) but keeps node_modules/
#                                and submodule contents — much faster to recover from.
set -euo pipefail
cd "$(dirname "$0")"

build() {
  if [ ! -f l1-contracts/lib/nitro-validator/foundry.toml ]; then
    git submodule update --init --recursive l1-contracts/lib/nitro-validator
  fi

  # `yarn install` first so noir-projects can call bb/aztec CLIs from yarn-project/node_modules/.bin.
  # l1-contracts has its own package.json + node_modules (for @aztec/l1-artifacts and bb), so its
  # bootstrap is self-contained. yarn-project's full bootstrap (codegen + workspace build) runs at
  # the end once the contract JSON exists.
  (cd yarn-project && corepack enable && yarn install)
  ./noir-projects/bootstrap.sh
  ./l1-contracts/bootstrap.sh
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
  terraform_fmt "$@"
}

# Fans out to each subdir's `test` target. Excludes the e2e jest suite (see CLI banner) — those
# tests need a per-file anvil/sandbox lifecycle and live behind
# `yarn-project/end-to-end-oxide/scripts/run_e2e_serial.sh`. Runs each subdir even if an earlier one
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

# Terraform format + validate. `--check` makes fmt CI-friendly; validate always runs (it's cheap
# and surfaces typos that fmt won't catch). Skips silently when terraform isn't installed so the
# top-level `format` target doesn't break on machines without an infra toolchain.
terraform_fmt() {
  if ! command -v terraform >/dev/null 2>&1; then
    echo "terraform not installed, skipping terraform fmt/validate" >&2
    return 0
  fi
  local check_flag=""
  for arg in "$@"; do
    [ "$arg" = "--check" ] && check_flag="-check"
  done
  terraform fmt $check_flag -recursive terraform
  for d in terraform/bootstrap terraform/envs/dev terraform/envs/staging terraform/envs/prod; do
    [ -f "$d/main.tf" ] || continue
    (cd "$d" && terraform init -backend=false -input=false -no-color >/dev/null && terraform validate -no-color)
  done
}

cmd="${1:-}"
shift || true

case "$cmd" in
  "")         build ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [format [--check]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
