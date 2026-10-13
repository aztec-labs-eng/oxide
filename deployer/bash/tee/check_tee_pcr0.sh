#!/usr/bin/env bash
# Print the OxidePortal approval argument for release.json's PCR0.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo 'usage: check_tee_pcr0.sh RELEASE_JSON' >&2
  exit 2
fi

pcr0=$(jq -er '.measurements.PCR0 | select(type == "string" and test("^[0-9A-Fa-f]{96}$"))' "$1") || {
  echo 'release.json must contain a 48-byte hex PCR0 without 0x' >&2
  exit 1
}

# cast decodes 0x-prefixed input as bytes and uses Ethereum Keccak-256.
hash=$(cast keccak "0x$pcr0")
[[ $hash =~ ^0x[0-9a-fA-F]{64}$ ]] || { echo 'cast returned an invalid hash' >&2; exit 1; }
[[ $hash != 0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293 ]] || {
  echo 'Nitro debug-mode PCR0 cannot be approved' >&2
  exit 1
}

printf '%s\n' "$hash"
