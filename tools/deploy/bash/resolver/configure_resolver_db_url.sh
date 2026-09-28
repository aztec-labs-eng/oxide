#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'usage: configure_resolver_db_url FOUNDATION_OUTPUT_JSON RUNTIME_OUTPUT_JSON' >&2
  exit 2
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
foundation=$(realpath "$1")
runtime=$(realpath "$2")

umask 077
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

node "$root/tools/deploy/dist/cli.js" write_resolver_db_url \
  "$foundation" "$runtime" "$scratch/db-url"

RESOLVER_DB_URL_FILE="$scratch/db-url" \
  bash "$root/tools/deploy/bash/shared/seed_env_secrets.sh" \
  "$root/infra/resolver/env.json" "$foundation" --managed-by proxy-configuration \
  --require RESOLVER_DB_URL
