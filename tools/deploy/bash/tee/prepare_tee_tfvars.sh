#!/usr/bin/env bash
# Resolve catalog selection and write temporary Terraform inputs.
set -euo pipefail

[[ $# -ge 3 && $# -le 4 ]] || {
  echo 'usage: prepare_tee_tfvars.sh platform|services|releases FLEET_ID OUT_DIR [REGISTRAR_COUNT]' >&2
  exit 2
}
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"
root=$(cd "$(dirname "$0")/../../../.." && pwd -P)
node "$root/tools/deploy/dist/cli.js" prepare_fleet \
  "$1" "$2" "$3" "$ENCLAVE_RELEASE_BUCKET" "${4:-0}"
