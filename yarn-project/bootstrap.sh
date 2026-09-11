#!/usr/bin/env bash
# Owns the dev workflow for the @oxide/* TypeScript workspaces. Subcommands:
#   ./bootstrap.sh                 — full setup: relink viem, regenerate L2 contract bindings, build all
#   ./bootstrap.sh build           — just the build step (relink + bindings + `yarn workspaces foreach … build`)
#   ./bootstrap.sh format          — prettier --write across every workspace's `src/`
#   ./bootstrap.sh format --check  — prettier --check (CI mode, exits non-zero if anything is unformatted)
#   ./bootstrap.sh format <pkg> [<pkg>…]  — restrict to specific workspace dirs (e.g. `format end-to-end`)
#   ./bootstrap.sh lint            — eslint across every @oxide workspace's `src/`
#   ./bootstrap.sh lint:fix        — eslint --fix across every @oxide workspace's `src/`
#   ./bootstrap.sh test            — `yarn run test` in every @oxide workspace that defines one;
#                                    excludes @oxide/end-to-end (those tests live behind `test:e2e`)
#   ./bootstrap.sh clean           — `git clean -ffdx .` — nuke every untracked path under yarn-project/
#                                    (incl. node_modules/, dest/, src/abis/)
#   ./bootstrap.sh clean-lite      — remove only what `build` produces (dest/, codegen, src/abis, relinks);
#                                    keeps node_modules/ for fast iteration
# Run `noir-projects/bootstrap.sh` first if the L2 contract source has changed.
set -euo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$ROOT/bootstrap_helpers.sh"

function build {
  # Idempotent on a populated tree, only does work when `yarn.lock` has changed since the last
  # install. Lives here (not at the top-level bootstrap) so `yarn-project/bootstrap.sh` is
  # self-contained — running it on a fresh clone gets you to a built TS workspace.
  if [ "${1:-}" = "--skip-install" ]; then
    shift
  else
    echo "→ Installing yarn deps"
    corepack enable
    yarn install
  fi
  if [ "$#" -gt 0 ]; then
    echo "Unknown build flag: $1" >&2
    return 1
  fi
  echo "→ Generating shared constants (oxide_constants.gen.ts + OxideConstants.gen.sol)"
  (cd oxide-lib && node scripts/gen_constants.mjs)
  # `@oxide/l1-contracts` has gitignored auto-generated `as const` ABI files (src/abis/*.ts)
  # produced from foundry's `out/`. Run its `generate` step before tsc walks the workspaces so
  # those files exist on a fresh checkout.
  echo "→ Generating @oxide/l1-contracts ABI bindings"
  (cd l1-contracts && yarn generate)
  # @oxide/noir-contracts.js codegens its L2 contract bindings from noir-projects artifacts as its
  # own `build` step; the topological `foreach` below builds it before @oxide/end-to-end consumes it.
  echo "→ Building all scoped TS workspaces (incl. @oxide/noir-contracts.js L2 bindings codegen)"
  yarn workspaces foreach -A --parallel --topological-dev --include '@*/*' run build
}

# Runs prettier across each workspace's `src/`.
# `--check` runs in non-mutating mode for CI; positional args restrict to specific workspace dirs.
function format {
  local arg="-w"
  local packages=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --check)    arg="--check" ;;
      -w|--write) arg="-w" ;;
      -*)
        echo "Unknown flag: $1" >&2
        return 1
        ;;
      *) packages+=("$1") ;;
    esac
    shift
  done

  local paths=()
  if [ ${#packages[@]} -eq 0 ]; then
    paths=(./*/src)
  else
    for pkg in "${packages[@]}"; do
      if [ ! -d "./$pkg/src" ]; then
        echo "Error: Package '$pkg' not found or has no src directory" >&2
        return 1
      fi
      paths+=("./$pkg/src")
    done
  fi

  if [ ! -x ./node_modules/.bin/prettier ]; then
    echo "prettier not installed; run \`yarn install\` first" >&2
    return 1
  fi

  find "${paths[@]}" -type f -regex '.*\.\(json\|js\|mjs\|cjs\|ts\)$' -print0 | \
    xargs -0 ./node_modules/.bin/prettier --log-level warn "$arg"
}

# Runs eslint across every scoped workspace's `src/`. Each workspace has its own
# `eslint.config.js` that re-exports the shared root config; deps live at the workspace root.
# eslint builds a type program over the whole workspace, so its peak is set by the type graph rather
# than by the files linted. @oxide/scripts' AWS SDK types need ~2.8GB, past node's default heap on a
# small CI runner.
LINT_NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=4096"

function lint {
  require_parallel
  local package_dirs=()
  local jobs joblog failed=()

  jobs="${LINT_JOBS:-2}"
  if [[ ! "$jobs" =~ ^[1-9][0-9]*$ ]]; then
    echo "LINT_JOBS must be a positive integer" >&2
    return 1
  fi
  jobs="$(get_num_cpus_max "$jobs")"

  if [ "$#" -gt 0 ]; then
    for selector in "$@"; do
      if [ ! -d "./$selector/src" ]; then
        echo "Error: Package '$selector' not found or has no src directory" >&2
        return 1
      fi
      package_dirs+=("$selector")
    done
  else
    while IFS= read -r line; do
      local location name
      location=$(echo "$line" | sed -n 's/.*"location":"\([^"]*\)".*/\1/p')
      name=$(echo "$line" | sed -n 's/.*"name":"\(@[^"]*\)".*/\1/p')
      if [ -n "$name" ]; then
        package_dirs+=("$location")
      fi
    done < <(yarn workspaces list --json)
  fi

  # Run each package's lint as its own GNU Parallel job (not a single combined
  # `yarn workspaces foreach --parallel` run) so a failure in one package does not hide the others
  # and we can tell which packages failed. `--joblog` records one exit code per job; clean it up on
  # return. Run every job to completion (no `--halt`) so one failing package cannot stop the rest.
  joblog="$(mktemp)"
  trap 'rm -f "$joblog"' RETURN
  export LINT_NODE_OPTIONS
  parallel --will-cite --tag --line-buffer -j "$jobs" --joblog "$joblog" \
    'cd {} && NODE_OPTIONS="$LINT_NODE_OPTIONS" yarn run lint' ::: "${package_dirs[@]}" || true

  # Column 1 of the joblog is the job's 1-based sequence number (matching the `:::` argument
  # order above), column 7 is its exit code. A joblog with fewer rows than packages means
  # GNU Parallel itself failed, so do not report success from an incomplete run.
  if [ "$(awk 'NR>1' "$joblog" | wc -l)" -ne "${#package_dirs[@]}" ]; then
    echo "lint did not run for every package (see output above)" >&2
    return 1
  fi
  while read -r seq exitval; do
    local package_dir="${package_dirs[$((seq - 1))]}"
    if [ "$exitval" != "0" ]; then
      rm -f "$package_dir/.eslintcache"
      failed+=("$package_dir")
    fi
  done < <(awk 'NR>1 {print $1, $7}' "$joblog")

  if [ "${#failed[@]}" -gt 0 ]; then
    echo "lint failures in: ${failed[*]}" >&2
    return 1
  fi
}

function lint_fix {
  NODE_OPTIONS="$LINT_NODE_OPTIONS" yarn workspaces foreach -A --include '@*/*' run lint:fix
}

# Runs the `test` script of every scoped workspace that defines one, skipping @oxide/end-to-end
# (those tests live behind `test:e2e` and need their own anvil/sandbox lifecycle — see
# `end-to-end/scripts/run_e2e_serial.sh`). Continues across workspaces on failure so a
# broken package doesn't hide failures in the others, then exits non-zero if any package failed.
function test_cmd {
  local failed=()
  # `yarn workspaces list --json` emits one `{location, name}` object per line. We want every
  # scoped workspace whose package.json has a `scripts.test` entry, except end-to-end.
  while IFS= read -r line; do
    local loc name
    loc=$(echo "$line"   | sed -n 's/.*"location":"\([^"]*\)".*/\1/p')
    name=$(echo "$line"  | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
    case "$name" in @*/*) ;; *) continue ;; esac
    [ "$name" = "@oxide/end-to-end" ] && continue
    # Skip packages without a `test` script — quieter than letting yarn print "Command not found".
    node -e "process.exit(require('./$loc/package.json').scripts?.test?0:1)" || continue
    echo "==> test $name"
    if ! yarn workspace "$name" run test; then
      failed+=("$name")
    fi
  done < <(yarn workspaces list --json)
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "yarn test failures in: ${failed[*]}" >&2
    return 1
  fi
}

# Reverses `build` build outputs only — does NOT touch `node_modules/` (that's a `yarn install`
# artifact, recovered cheaply on the next `build`).
function clean_lite {
  echo "→ Removing per-workspace dest/ build outputs"
  rm -rf ./*/dest

  echo "→ Removing @oxide/l1-contracts generated ABI bindings"
  rm -rf l1-contracts/src/abis

  echo "→ Removing @oxide/noir-contracts.js generated L2 contract bindings"
  rm -rf noir-contracts.js/dest noir-contracts.js/src noir-contracts.js/artifacts noir-contracts.js/codegenCache.json
}

# Hard reset to a state equivalent to a fresh checkout of yarn-project/. Removes every untracked
# path under here (including `node_modules/` and ignored files), scoped to this directory via the
# `.` pathspec — leaves the rest of the repo alone.
function clean {
  echo "→ git clean -ffdx . (untracked + ignored, scoped to yarn-project/)"
  git clean -ffdx .
}

cmd="${1:-}"
shift || true

case "$cmd" in
  "")
    build
    ;;
  build)
    build "$@"
    ;;
  format)
    format "$@"
    ;;
  lint)
    lint "$@"
    ;;
  lint:fix)
    lint_fix
    ;;
  test)
    test_cmd
    ;;
  clean)
    clean
    ;;
  clean-lite)
    clean_lite
    ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [build [--skip-install]|format [--check] [<pkg>...]|lint [<pkg>...]|lint:fix|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
