#!/usr/bin/env bash
# Installs the `noir-execute` witness solver from a noir GitHub release.
#
#   bash install-noir-execute.sh <dest-path> [amd64|arm64]
#
# NOIR_EXECUTE_VERSION below is the pin for the executor. It is independent of the compiler named by `noir_version`
# in noir-projects/resolver_circuit/pinned/resolver_circuit.json: resolver-proof's witness suite checks that this
# executor solves that artifact to the same witness as the wasm solver, so ci-jest validates a bump. The
# resolver-service image and .github/workflows/ci-jest.yml both run this script.
#
# Linux only: the checksums cover the x86_64 and aarch64 linux-gnu archives. On a Mac use `noirup -v <version>` with
# NARGO_HOME set to a scratch directory, so it does not replace your nargo.
# Needs bash, curl, CA certificates, tar, gzip, coreutils and findutils.
set -euo pipefail

NOIR_EXECUTE_VERSION=1.0.0-rc.1

dest=${1:-}
arch=${2:-}
[ -n "$dest" ] || {
  echo "usage: $0 <dest-path> [amd64|arm64]" >&2
  exit 1
}

if [ -z "$arch" ]; then
  # A direct run must match this machine. Docker builds pass TARGETARCH instead, so a cross-platform build downloads
  # the archive for the image's platform rather than the builder's.
  [ "$(uname -s)" = Linux ] || {
    echo "$0 installs the linux release only. On a Mac: noirup -v $NOIR_EXECUTE_VERSION (with NARGO_HOME set to a scratch directory)." >&2
    exit 1
  }
  arch=$(uname -m)
fi

case "$arch" in
  amd64 | x86_64)
    target=x86_64-unknown-linux-gnu
    sha256=ecbce81237c97caa1b89e707adb57cb323980814b3117f5984fb3eee9fd3eb5f
    ;;
  arm64 | aarch64)
    target=aarch64-unknown-linux-gnu
    sha256=aa95083e4128ff49d810721a5982a2b34118425c44e8e9c403c241d7f6528519
    ;;
  *)
    echo "no noir release for architecture '$arch'" >&2
    exit 1
    ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

url="https://github.com/noir-lang/noir/releases/download/v${NOIR_EXECUTE_VERSION}/noir-${target}.tar.gz"
echo "Installing noir-execute ${NOIR_EXECUTE_VERSION} (${target}) to ${dest}"
curl -fsSL --retry 3 -o "$tmp/noir.tar.gz" "$url"
echo "${sha256}  ${tmp}/noir.tar.gz" | sha256sum -c - >/dev/null

# The archive holds every binary of the release. Linux entries carry a ./ prefix, so the member is located, not named.
mkdir "$tmp/noir"
tar xzf "$tmp/noir.tar.gz" -C "$tmp/noir"
matches=$(find "$tmp/noir" -type f -name noir-execute)
[ "$(printf '%s\n' "$matches" | grep -c .)" -eq 1 ] || {
  echo "expected exactly one noir-execute in $url, found: ${matches:-none}" >&2
  exit 1
}

install -m 755 "$matches" "$dest"
got=$("$dest" --version)
[ "$got" = "noir-execute version = ${NOIR_EXECUTE_VERSION}" ] || {
  echo "installed binary reports '$got', expected ${NOIR_EXECUTE_VERSION}" >&2
  exit 1
}
