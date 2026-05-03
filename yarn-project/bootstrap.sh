#!/usr/bin/env bash
# Owns the dev workflow for the @oxide/* TypeScript workspaces. Subcommands:
#   ./bootstrap.sh                 — full setup: relink viem, regenerate L2 contract bindings, build all
#   ./bootstrap.sh build           — just the build step (relink + bindings + `yarn workspaces foreach … build`)
#   ./bootstrap.sh format          — prettier --write across every workspace's `src/`
#   ./bootstrap.sh format --check  — prettier --check (CI mode, exits non-zero if anything is unformatted)
#   ./bootstrap.sh format <pkg> [<pkg>…]  — restrict to specific workspace dirs (e.g. `format end-to-end-oxide`)
# Run `noir-projects/bootstrap.sh` first if the L2 contract source has changed.
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
BUILDER_CLI="$ROOT/aztec_packages/yarn-project/builder/dest/bin/cli.js"
CONTRACT_JSON="$ROOT/noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json"
TS_ARTIFACTS_DIR="end-to-end-oxide/artifacts"

# `oxide_poc/yarn-project` and `aztec_packages/yarn-project` are independent yarn
# workspace roots, so each gets its own copy of `viem`/`abitype` even though they
# resolve to the same package@version. TypeScript identifies types by file path,
# so `getContract` from our viem and an `l1Client` typed by aztec_packages's viem
# are treated as incompatible. Repointing our copies at the aztec_packages copies
# unifies the paths. Idempotent — re-run after every `yarn install`.
function relink_aztec_deps {
  # `oxide_poc/yarn-project` and `aztec_packages/yarn-project` are independent yarn workspace roots,
  # so each gets its own copy of viem/abitype/etc. even though they resolve to the same package@version.
  # TypeScript identifies types by file path, so e.g. `getContract` from our viem and an `l1Client`
  # typed by aztec_packages's viem get treated as incompatible. Repointing our copies at the
  # aztec_packages copies unifies the paths. Idempotent — re-run after every `yarn install`.
  #
  # We extend the same trick to `@trivago/prettier-plugin-sort-imports` so prettier can find the
  # plugin our symlinked `.prettierrc.json` references without us having to add it to our deps.
  echo "→ Aligning viem/abitype/prettier-plugin with aztec_packages"
  relink() {
    local link_path="node_modules/$1" target="$2"
    if [ -L "$link_path" ]; then
      return  # already a symlink — assume it points where we want
    fi
    rm -rf "$link_path"
    mkdir -p "$(dirname "$link_path")"
    ln -s "$target" "$link_path"
  }
  relink viem      "../../aztec_packages/yarn-project/node_modules/viem"
  relink abitype   "../../aztec_packages/yarn-project/node_modules/viem/node_modules/abitype"
  relink @trivago/prettier-plugin-sort-imports \
                   "../../../aztec_packages/yarn-project/node_modules/@trivago/prettier-plugin-sort-imports"
}

function regen_contract_bindings {
  if [ ! -f "$BUILDER_CLI" ]; then
    echo "aztec-builder not built; bootstrap aztec_packages first" >&2
    exit 1
  fi
  if [ ! -f "$CONTRACT_JSON" ]; then
    echo "asserted_token_contract JSON not found; run noir-projects/bootstrap.sh first" >&2
    exit 1
  fi
  echo "→ Regenerating typed contract bindings under $TS_ARTIFACTS_DIR"
  (cd "$TS_ARTIFACTS_DIR" && node "$BUILDER_CLI" codegen "$CONTRACT_JSON" -o . -f)
}

function build {
  relink_aztec_deps
  regen_contract_bindings
  echo "→ Building @oxide/tee, @oxide/escape-door-proof, @oxide/oxide-client, @oxide/scripts, @oxide/end-to-end"
  yarn workspaces foreach -At --include '@oxide/*' run build
}

# Mirrors aztec_packages/yarn-project/bootstrap.sh's `format`: prettier across each workspace's `src/`.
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

cmd="${1:-}"
shift || true

case "$cmd" in
  "")
    build
    ;;
  build)
    build
    ;;
  format)
    format "$@"
    ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [build|format [--check] [<pkg>...]]" >&2
    exit 1
    ;;
esac
