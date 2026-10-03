#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 2 ]] || { echo 'usage: etherplan_workspace ENVIRONMENT UNIT_ID' >&2; exit 2; }
environment=$1
unit_id=$2

[[ $environment =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
  echo 'Environment must be a 2-16 character lowercase DNS label' >&2
  exit 2
}
# The unit ID grammar of tools/deploy/src/lib/unit_id.ts.
[[ $unit_id =~ ^[a-z]{1,4}-v[1-9][0-9]*$ && ${#unit_id} -le 32 ]] || {
  echo 'Unit ID must be 1-4 lowercase letters followed by -vN, at most 32 characters' >&2
  exit 2
}

# The separator cannot occur in either component, so the mapping is unambiguous.
printf '%s__%s\n' "$environment" "$unit_id"
