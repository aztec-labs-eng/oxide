#!/usr/bin/env bash
# Check the EIF bytes and fresh Nitro measurements against a host release.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'usage: check_tee_eif.sh HOST_RELEASE_JSON EIF' >&2
  exit 2
fi

host_release=$1
eif=$2
expected_sha=$(jq -er '.eif.sha256 | select(type == "string" and test("^[0-9a-f]{64}$"))' "$host_release")
actual_sha=$(sha256sum "$eif" | cut -d' ' -f1)
[[ $actual_sha == "$expected_sha" ]] || { echo 'EIF SHA256 differs from host release' >&2; exit 1; }

measurement_filter='{PCR0,PCR1,PCR2} | select(all(.[]; type == "string" and test("^[0-9A-Fa-f]{96}$")))'
expected_pcrs=$(jq -cSe ".measurements | $measurement_filter" "$host_release")
actual_pcrs=$(nitro-cli describe-eif --eif-path "$eif" | jq -cSe ".Measurements | $measurement_filter")
[[ $actual_pcrs == "$expected_pcrs" ]] || { echo 'EIF PCR0/1/2 differ from host release' >&2; exit 1; }

echo "EIF SHA256 and PCR0/1/2 verified: $actual_sha"
