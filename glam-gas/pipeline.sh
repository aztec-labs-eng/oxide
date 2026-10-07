#!/usr/bin/env bash
# Run everything left, one heavy job at a time: runs 2-3 of main, then build and run next, v6, fp.
# Usage: pipeline.sh <cp>...   (default: main next v6 fp). Skips finished jobs (queue.sh) and built worktrees.
HERE=$(cd "$(dirname "$0")" && pwd)
LOG="$HERE/results/pipeline.log"
for cp in "${@:-main next v6 fp}"; do
  for c in $cp; do
    WT=$(cd "$HERE/../../oxide-glam-$c" && pwd)
    VER=$(sed -n 's/^AZTEC_TOOLCHAIN_VERSION="\(.*\)"/\1/p' "$WT/aztec-toolchain.sh")
    if [ ! -f "$WT/.glam-built" ]; then
      echo "$(date -Is) build $c ($VER)" >> "$LOG"
      if (cd "$WT" && PATH="$HOME/.aztec/versions/$VER/bin:$PATH" ./bootstrap.sh) > "$HERE/results/build-$c.log" 2>&1; then
        touch "$WT/.glam-built"
      else
        echo "$(date -Is) build $c FAILED" >> "$LOG"
        continue
      fi
    fi
    node "$HERE/abi_map.mjs" "$WT" "$HERE/results/abi/$c.json" >> "$LOG" 2>&1
    jobs="$HERE/results/jobs-$c.txt"
    : > "$jobs"
    for run in 1 2 3; do for hf in osaka amsterdam; do
      while read -r s; do [ -n "$s" ] && echo "$c $hf $s $run"; done < "$HERE/suites.txt"
    done; done >> "$jobs"
    echo "$(date -Is) queue $c" >> "$LOG"
    "$HERE/queue.sh" "$jobs"
    echo "$(date -Is) done $c" >> "$LOG"
  done
done
