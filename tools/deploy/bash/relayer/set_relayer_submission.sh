#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 3 ]] || { echo 'usage: set_relayer_submission CONFIG_JSON OUT_DIR on|off' >&2; exit 2; }
[[ $3 == on || $3 == off ]] || exit 2
root=$(cd "$(dirname "$0")/../../../.." && pwd -P)
config=$(realpath "$1")
mkdir -p "$2"
out=$(cd "$2" && pwd -P)
node -e 'console.log(Date.now())' > "$out/submission-start-ms"
if [[ $3 == on ]]; then
  (cd "$root" && corepack yarn deploy relayer_check_secrets "$config" "$out" require-signer)
fi
bash "$root/tools/deploy/bash/relayer/apply_relayer_runtime.sh" "$config" "$out" all "$3" reuse-image
(cd "$root" && corepack yarn deploy relayer_restart "$config" "$out")
