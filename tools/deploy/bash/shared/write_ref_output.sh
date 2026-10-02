#!/usr/bin/env bash
# Expose a published catalog reference to a reusable GitHub Actions workflow.
set -euo pipefail

[[ $# == 2 ]] || { echo 'usage: write_ref_output.sh FILE OUTPUT_NAME' >&2; exit 2; }
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

reference=$(jq -c -e '
  (.path | strings) as $path |
  (.sha256 | strings) as $sha256 |
  select($path | length > 0) |
  select($sha256 | test("^[0-9a-f]{64}$")) |
  {path: $path, sha256: $sha256}
' "$1")
printf '%s=%s\n' "$2" "$reference" >> "$GITHUB_OUTPUT"
