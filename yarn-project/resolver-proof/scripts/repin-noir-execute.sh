#!/usr/bin/env bash
# Pins install-noir-execute.sh to a noir release: the version and the sha256 of each linux tarball.
#
#   bash repin-noir-execute.sh <version>
#
# Each digest is computed from the downloaded bytes and must match the digest that GitHub lists for the release asset.
# Review the resulting diff like any other dependency bump.
set -euo pipefail

version=${1:-}
[ -n "$version" ] || {
  echo "usage: $0 <version>" >&2
  exit 1
}

installer="$(cd "$(dirname "$0")" && pwd)/install-noir-execute.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Sets $sha to the verified digest of the tarball for target $1. Not called in $(...), so errexit applies.
pin() {
  local name="noir-$1.tar.gz" local_sha listed_sha
  curl -fsSL --retry 3 -o "$tmp/$name" "https://github.com/noir-lang/noir/releases/download/v${version}/${name}"
  local_sha=$(shasum -a 256 "$tmp/$name" | cut -d' ' -f1)
  listed_sha=$(gh release view "v${version}" -R noir-lang/noir --json assets \
    --jq ".assets[] | select(.name == \"$name\") | .digest | ltrimstr(\"sha256:\")")
  [ -n "$listed_sha" ] && [ "$local_sha" = "$listed_sha" ] || {
    echo "$name: downloaded sha256 $local_sha, GitHub lists '${listed_sha}'" >&2
    exit 1
  }
  sha=$local_sha
}

pin x86_64-unknown-linux-gnu
x86_64=$sha
pin aarch64-unknown-linux-gnu
aarch64=$sha

perl -pi -e "
  s/^NOIR_EXECUTE_VERSION=.*/NOIR_EXECUTE_VERSION=${version}/;
  s/^SHA256_X86_64=.*/SHA256_X86_64=${x86_64}/;
  s/^SHA256_AARCH64=.*/SHA256_AARCH64=${aarch64}/;
" "$installer"

grep -E '^(NOIR_EXECUTE_VERSION|SHA256_[A-Z0-9_]+)=' "$installer"
