#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 2 ]] || { echo 'usage: etherplan_workspace ENVIRONMENT DEPLOYMENT_ID' >&2; exit 2; }
environment=$1
deployment_id=$2

[[ $environment =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
  echo 'Environment must be a 2-16 character lowercase DNS label' >&2
  exit 2
}
[[ $deployment_id =~ ^[a-z][a-z0-9-]{0,46}[a-z0-9]$ ]] || {
  echo 'Deployment ID must be a 2-48 character lowercase DNS label' >&2
  exit 2
}

# The separator cannot occur in either component, so the mapping is unambiguous.
printf '%s__%s\n' "$environment" "$deployment_id"
