#!/usr/bin/env bash
# Check the EIF bytes and fresh Nitro measurements against release.json.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'usage: check_tee_eif.sh RELEASE_JSON EIF' >&2
  exit 2
fi

manifest=$1
eif=$2
expected_sha=$(jq -er '.eifSha256 | select(type == "string" and test("^[0-9a-f]{64}$"))' "$manifest")
actual_sha=$(sha256sum "$eif" | cut -d' ' -f1)
[[ $actual_sha == "$expected_sha" ]] || { echo 'EIF SHA256 differs from release.json' >&2; exit 1; }

measurement_filter='{PCR0,PCR1,PCR2} | select(all(.[]; type == "string" and test("^[0-9A-Fa-f]{96}$")))'
expected_pcrs=$(jq -cSe ".measurements | $measurement_filter" "$manifest")
actual_pcrs=$(nitro-cli describe-eif --eif-path "$eif" | jq -cSe ".Measurements | $measurement_filter")
[[ $actual_pcrs == "$expected_pcrs" ]] || { echo 'EIF PCR0/1/2 differ from release.json' >&2; exit 1; }

echo "EIF SHA256 and PCR0/1/2 verified: $actual_sha"
