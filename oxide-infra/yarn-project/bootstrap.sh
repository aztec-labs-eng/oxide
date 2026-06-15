#!/usr/bin/env bash
# Owns the dev workflow for the @oxide/* TypeScript workspaces. Subcommands:
#   ./bootstrap.sh                 — full setup: yarn install + build every @oxide workspace
#   ./bootstrap.sh build           — just the build step
#   ./bootstrap.sh format          — prettier --write across every workspace's `src/`
#   ./bootstrap.sh format --check  — prettier --check (CI mode, exits non-zero if unformatted)
#   ./bootstrap.sh format <pkg>…   — restrict to specific workspace dirs (e.g. `format resolver-lib`)
#   ./bootstrap.sh lint            — eslint across every @oxide workspace's `src/`
#   ./bootstrap.sh lint:fix        — eslint --fix across every @oxide workspace's `src/`
#   ./bootstrap.sh test            — `yarn run test` in every @oxide workspace that defines one
#   ./bootstrap.sh clean           — `git clean -ffdx .` — nuke every untracked path under yarn-project/
#   ./bootstrap.sh clean-lite      — remove only what `build` produces (dest/); keeps node_modules/
set -euo pipefail
cd "$(dirname "$0")"

function build {
  # Idempotent on a populated tree: yarn short-circuits warm installs. Self-contained so running
  # this on a fresh clone gets you to a built TS workspace.
  echo "→ Installing yarn deps"
  corepack enable
  yarn install
  echo "→ Building @oxide/* workspaces"
  yarn workspaces foreach -At --include '@oxide/*' run build
}

# Runs prettier across each workspace's `src/`. `--check` is non-mutating (CI); positional args
# restrict to specific workspace dirs.
function format {
  local arg="-w"
  local packages=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --check)    arg="--check" ;;
      -w|--write) arg="-w" ;;
      -*)         echo "Unknown flag: $1" >&2; return 1 ;;
      *)          packages+=("$1") ;;
    esac
    shift
  done

  local paths=()
  if [ ${#packages[@]} -eq 0 ]; then
    paths=(./*/src)
  else
    for pkg in "${packages[@]}"; do
      [ -d "./$pkg/src" ] || { echo "Error: package '$pkg' not found or has no src/" >&2; return 1; }
      paths+=("./$pkg/src")
    done
  fi

  [ -x ./node_modules/.bin/prettier ] || { echo "prettier not installed; run \`yarn install\` first" >&2; return 1; }

  find "${paths[@]}" -path './l1-contracts/src/abis' -prune -o -type f -regex '.*\.\(json\|js\|mjs\|cjs\|ts\)$' -print0 \
    | xargs -0 ./node_modules/.bin/prettier --log-level warn "$arg"
}

# eslint across every @oxide workspace's `src/`. `lint` fails fast on the first error; `lint:fix`
# continues across every workspace so a single failure doesn't block fixing the rest.
function lint {
  for pkg in $(yarn workspaces list --json | sed -n 's/.*"name":"\(@oxide\/[^"]*\)".*/\1/p'); do
    echo "==> lint $pkg"
    yarn workspace "$pkg" run lint
  done
}

function lint_fix {
  yarn workspaces foreach -A --include '@oxide/*' run lint:fix
}

# Runs the `test` script of every @oxide workspace that defines one. Continues across workspaces on
# failure so a broken package doesn't hide the others, then exits non-zero if any failed.
function test_cmd {
  local failed=()
  while IFS= read -r line; do
    local loc name
    loc=$(echo "$line"  | sed -n 's/.*"location":"\([^"]*\)".*/\1/p')
    name=$(echo "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
    case "$name" in @oxide/*) ;; *) continue ;; esac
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

# Reverses `build` outputs only — leaves node_modules/ (cheap to recover on the next build).
function clean_lite {
  echo "→ Removing per-workspace dest/ build outputs"
  rm -rf ./*/dest
}

# Hard reset equivalent to a fresh checkout of yarn-project/, scoped to this dir via the `.` pathspec.
function clean {
  echo "→ git clean -ffdx . (untracked + ignored, scoped to yarn-project/)"
  git clean -ffdx .
}

cmd="${1:-}"
shift || true
case "$cmd" in
  "")         build ;;
  build)      build ;;
  format)     format "$@" ;;
  lint)       lint ;;
  lint:fix)   lint_fix ;;
  test)       test_cmd ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [build|format [--check] [<pkg>...]|lint|lint:fix|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
