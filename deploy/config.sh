#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=util/environment.sh
source "$SCRIPT_DIR/util/environment.sh"

usage() {
  cat <<'EOF'
Usage:
  oxide config environment --env <e> --json
  oxide config terraform   --env <e> --tree world|protocol|resolver|relayer --json
EOF
}

kind="${1:-}"
shift || true
env_name=""
tree=""
json=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --env) [ "$#" -ge 2 ] || { echo "ERROR: --env requires a value." >&2; exit 2; }; env_name="$2"; shift 2 ;;
    --tree) [ "$#" -ge 2 ] || { echo "ERROR: --tree requires a value." >&2; exit 2; }; tree="$2"; shift 2 ;;
    --json) json=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown config option '$1'." >&2; exit 2 ;;
  esac
done
[ -n "$env_name" ] || { echo "ERROR: --env is required." >&2; exit 2; }
[ "$json" = true ] || { echo "ERROR: --json is required for stable config output." >&2; exit 2; }

case "$kind" in
  environment) [ -z "$tree" ] || { echo "ERROR: --tree applies only to config terraform." >&2; exit 2; }; oxide::environment_json "$env_name" ;;
  terraform) [ -n "$tree" ] || { echo "ERROR: config terraform requires --tree." >&2; exit 2; }; oxide::terraform_environment_json "$env_name" "$tree" ;;
  *) usage >&2; exit 2 ;;
esac
