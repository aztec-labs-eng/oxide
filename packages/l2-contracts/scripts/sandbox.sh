#!/usr/bin/env bash
# Launch a local Aztec network (anvil + aztec node + PXE) on the default ports.
# Run this in a dedicated terminal - keep it running while executing the e2e tests.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
package_dir="$(cd "$script_dir/.." && pwd)"
log_root="${OXIDE_SANDBOX_LOG_ROOT:-$package_dir/.sandbox}"
run_id="${OXIDE_SANDBOX_RUN_ID:-$(date '+%Y%m%d-%H%M%S')}"
run_dir="$log_root/$run_id"
log_file="$run_dir/local-network.log"
diagnostics_dir="${HOME}/Library/Logs/DiagnosticReports"
launch_epoch="$(date +%s)"

mkdir -p "$run_dir" "$run_dir/bb" "$run_dir/acvm" "$run_dir/data"

if [[ -x /opt/homebrew/bin/bash ]]; then
  export PATH="/opt/homebrew/bin:$PATH"
elif [[ -x /usr/local/bin/bash ]]; then
  export PATH="/usr/local/bin:$PATH"
fi
export PATH="$HOME/.aztec/current/bin:$HOME/.aztec/current/node_modules/.bin:$HOME/.aztec/bin:$PATH"
if command -v aztec-up >/dev/null 2>&1; then
  if aztec_env="$(aztec-up env 2>/dev/null)"; then
    eval "$aztec_env"
    hash -r
  fi
fi
# Swap in a newer anvil while keeping aztec's bundled `forge`/`cast`/`chisel`.
# Aztec releases through `4.2.0-aztecnr-rc.2` bundle anvil 1.4.1, which predates
# Foundry PR #13588 (merged 2026-03-02) that wired in the EIP-2935 blockhash
# history predeploy. `Portal.withdraw` relies on that predeploy, so we need a
# newer anvil - install one via `foundryup --install nightly`. Overriding the
# whole `~/.foundry/bin` on PATH breaks aztec's deploy script, which expects
# the bundled `forge`, so we build a shim dir containing *only* `anvil` and
# prepend that instead. Source binary defaults to `~/.foundry/bin/anvil`;
# override via `OXIDE_SANDBOX_ANVIL=/path/to/anvil`.
anvil_override="${OXIDE_SANDBOX_ANVIL:-$HOME/.foundry/bin/anvil}"
anvil_shim_dir="$run_dir/bin-shim"
mkdir -p "$anvil_shim_dir"
ln -sf "$anvil_override" "$anvil_shim_dir/anvil"
export PATH="$anvil_shim_dir:$PATH"
hash -r
export LOG_LEVEL="${LOG_LEVEL:-verbose}"
export LOG_MULTILINE="${LOG_MULTILINE:-true}"
export LOG_NO_COLOR_PER_ACTOR="${LOG_NO_COLOR_PER_ACTOR:-true}"
export RPC_MAX_BODY_SIZE="${RPC_MAX_BODY_SIZE:-25mb}"
export BB_SKIP_CLEANUP="${BB_SKIP_CLEANUP:-true}"
export BB_WORKING_DIRECTORY="${BB_WORKING_DIRECTORY:-$run_dir/bb}"
export ACVM_WORKING_DIRECTORY="${ACVM_WORKING_DIRECTORY:-$run_dir/acvm}"
export DATA_DIRECTORY="${DATA_DIRECTORY:-$run_dir/data}"

if [[ "${SANDBOX_TRACE:-0}" == "1" ]]; then
  set -x
fi

touch "$log_file"

say() {
  printf '%s\n' "$*"
  printf '%s\n' "$*" >> "$log_file"
}

find_aztecrc() {
  local dir="$package_dir"
  while [[ "$dir" != "/" ]]; do
    if [[ -f "$dir/.aztecrc" ]]; then
      printf '%s\n' "$dir/.aztecrc"
      return 0
    fi
    dir="$(dirname "$dir")"
  done
}

report_port_listener() {
  local port=$1
  local listener
  listener="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "$listener" ]]; then
    say "Port $port already has a listener:"
    say "$listener"
  fi
}

report_recent_crashes() {
  if [[ ! -d "$diagnostics_dir" ]]; then
    return
  fi

  local report
  local found=0
  while IFS= read -r report; do
    [[ -z "$report" ]] && continue

    local modified_epoch
    modified_epoch="$(stat -f '%m' "$report" 2>/dev/null || echo 0)"
    if [[ "$modified_epoch" -lt "$launch_epoch" ]]; then
      continue
    fi

    if [[ $found -eq 0 ]]; then
      say ""
      say "New crash reports since launch:"
      found=1
    fi

    say "$report"
    local summary
    summary="$(rg -n '"exception"|"signal"|"message"|AvmSimulateNapi|cancelSimulation' "$report" -m 8 2>/dev/null || true)"
    if [[ -n "$summary" ]]; then
      say "$summary"
    fi
  done <<< "$(find "$diagnostics_dir" -maxdepth 1 -type f \( -name 'node-*.ips' -o -name 'bb-*.ips' -o -name 'aztec-*.ips' \) | sort)"
}

if ! command -v aztec >/dev/null 2>&1; then
  say "aztec CLI not found on PATH: $PATH"
  exit 127
fi

aztec_bin="$(command -v aztec)"
aztec_version="$(aztec --version 2>&1 || true)"
aztecrc_file="$(find_aztecrc || true)"

say "Sandbox run directory: $run_dir"
say "Sandbox log file: $log_file"
say "aztec executable: $aztec_bin"
say "aztec version: $aztec_version"
if [[ -n "$aztecrc_file" ]]; then
  say "aztec version pin: $(tr -d '[:space:]' < "$aztecrc_file") ($aztecrc_file)"
fi
say "LOG_LEVEL=$LOG_LEVEL"
say "RPC_MAX_BODY_SIZE=$RPC_MAX_BODY_SIZE"
say "BB_WORKING_DIRECTORY=$BB_WORKING_DIRECTORY"
say "ACVM_WORKING_DIRECTORY=$ACVM_WORKING_DIRECTORY"
say "DATA_DIRECTORY=$DATA_DIRECTORY"
if [[ "$LOG_LEVEL" == *";"* ]]; then
  say "Warning: composite LOG_LEVEL values can suppress bb child process logs."
fi
report_port_listener 8545
report_port_listener 8080
report_port_listener 8081
report_port_listener 40400

set +e
aztec start --local-network 2>&1 | tee -a "$log_file"
status=${PIPESTATUS[0]}
set -e

if [[ $status -ne 0 ]]; then
  say ""
  say "Aztec local network exited with status $status"
  say "Log file: $log_file"
  say "BB working directory: $BB_WORKING_DIRECTORY"
  say "ACVM working directory: $ACVM_WORKING_DIRECTORY"
  say "Data directory: $DATA_DIRECTORY"
  if [[ -f "$log_file" ]]; then
    echo
    echo "Last ${SANDBOX_LOG_TAIL_LINES:-120} log lines:"
    tail -n "${SANDBOX_LOG_TAIL_LINES:-120}" "$log_file"
  fi
  report_recent_crashes
fi

exit "$status"
