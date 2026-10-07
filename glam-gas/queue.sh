#!/usr/bin/env bash
# Run jobs one at a time. Each job line: <cp> <hardfork> <suite> <run> [fork-mode].
# Skips a job when results/runs.jsonl already has a passing entry for it.
# Usage: queue.sh <jobs-file>
HERE=$(cd "$(dirname "$0")" && pwd)
while read -r cp hf suite run fm; do
  [ -z "$cp" ] && continue
  tag=$hf; [ "${fm:-1}" = 1 ] || tag=$hf-nofork
  if [ -f "$HERE/results/runs.jsonl" ] && grep -qF "\"code_point\":\"$cp\",\"hardfork\":\"$tag\",\"suite\":\"$suite\",\"run\":$run,\"exit\":0" "$HERE/results/runs.jsonl"; then continue; fi
  "$HERE/run_suite.sh" "$cp" "$hf" "$suite" "$run" "${fm:-1}" || true
done < "$1"
