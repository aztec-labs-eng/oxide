#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 3 ]] || { echo 'usage: relayer_state CONFIG_JSON OUT_DIR check|foundation|runtime|both' >&2; exit 2; }
# shellcheck source=deployer/bash/lib/relayer_common.sh
source "$(dirname "$0")/../lib/relayer_common.sh"
relayer_load "$1" "$2"
case "$3" in
  check)
    for kind in foundation runtime; do
      relayer_tf_init "$kind"
      relayer_tf_outputs "$kind" > "$relayer_out/$kind-previous.json"
      if [[ $(jq 'length' "$relayer_out/$kind-previous.json") -gt 0 ]]; then
        relayer_check_outputs "$kind" "$relayer_out/$kind-previous.json" previous
      fi
    done
    ;;
  foundation|runtime) relayer_refresh_outputs "$3" ;;
  both) relayer_refresh_outputs foundation; relayer_refresh_outputs runtime ;;
  *) echo 'Expected check, foundation, runtime, or both' >&2; exit 2 ;;
esac
