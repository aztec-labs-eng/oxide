#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_PATH:?GITHUB_PATH is required}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=aztec-toolchain.sh
source "$script_dir/../../../aztec-toolchain.sh"
AZTEC_VERSION="$AZTEC_TOOLCHAIN_VERSION"

toolchain_ready() {
  local bin_dir="$1" tool got
  for tool in aztec aztec-nargo aztec-bb aztec-txe aztec-forge aztec-cast aztec-anvil; do
    [[ -x "$bin_dir/$tool" ]] || return 1
  done
  got="$("$bin_dir/aztec" --version 2>/dev/null | tail -n 1 || true)"
  [[ "$got" == "$AZTEC_VERSION" ]]
}

current_bin="$HOME/.aztec/current/bin"
version_bin="$HOME/.aztec/versions/$AZTEC_VERSION/bin"
if toolchain_ready "$current_bin"; then
  selected_bin="$current_bin"
elif toolchain_ready "$version_bin"; then
  selected_bin="$version_bin"
elif aztec_path="$(command -v aztec 2>/dev/null)" && toolchain_ready "$(dirname "$aztec_path")"; then
  selected_bin="$(dirname "$aztec_path")"
else
  echo "Installing Aztec toolchain $AZTEC_VERSION"
  VERSION="$AZTEC_VERSION" bash -i <(curl -fsSL "https://install.aztec.network/$AZTEC_VERSION")
  selected_bin="$current_bin"
  toolchain_ready "$selected_bin" || {
    echo "Aztec installer did not provide the complete $AZTEC_VERSION toolchain in $selected_bin" >&2
    exit 1
  }
fi

echo "Using Aztec toolchain $AZTEC_VERSION from $selected_bin"
export PATH="$selected_bin:$PATH"
printf '%s\n' "$selected_bin" >> "$GITHUB_PATH"
