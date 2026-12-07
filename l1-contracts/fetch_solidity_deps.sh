#!/usr/bin/env bash
# Fetches the pinned Solidity repositories that foundry.toml maps from .deps. It needs only git, so a build that does
# not run the deployer can use it. Builds may run it at the same time: each repository is fetched beside its place and
# renamed into it, so a build never reads a partial checkout.
set -euo pipefail
cd "$(dirname "$0")"

deps=(
  "nitro-validator https://github.com/base/nitro-validator.git 55860bc2f7b934fa0337ca057ac18f0a53760c21"
  "solidity-lib https://github.com/dl-solarity/solidity-lib.git b94757194de6436062c2d68118c0352be84ac4be"
)

at_pin() { [ -e "$1/.git" ] && [ "$(git -C "$1" rev-parse HEAD 2>/dev/null)" = "$2" ]; }

mkdir -p .deps
for dep in "${deps[@]}"; do
  read -r name url commit <<<"$dep"
  dir=".deps/$name"
  at_pin "$dir" "$commit" && continue
  stale=$([ -e "$dir" ] && echo true || echo false)
  tmp=$(mktemp -d ".deps/.$name.XXXXXX")
  git -C "$tmp" init -q
  git -C "$tmp" fetch -q --depth 1 "$url" "$commit"
  git -C "$tmp" checkout --detach -q FETCH_HEAD
  # Only a checkout that was already there and off its pin is removed, never one another run just put in place.
  if $stale && ! at_pin "$dir" "$commit"; then rm -rf "${dir:?}"; fi
  # When another run finished first, mv fails or puts this copy inside that run's: drop it either way.
  mv "$tmp" "$dir" 2>/dev/null || true
  rm -rf "${tmp:?}" "${dir:?}/${tmp##*/}"
  at_pin "$dir" "$commit" || { echo "fetch_solidity_deps: $dir is not at $commit" >&2; exit 1; }
done
