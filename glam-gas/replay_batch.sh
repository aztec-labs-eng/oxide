#!/usr/bin/env bash
# Replay each target tx under Osaka and Amsterdam. Usage: replay_batch.sh <targets> <out.jsonl> [port] [gas-limit]
# With gas-limit, every replay uses that limit (see replay_sepolia.py).
HERE=$(cd "$(dirname "$0")" && pwd)
V=$(cd "$HERE/../../glam-gas-tools/foundry-v1.8.5/bin" && pwd)
while read -r tx inner post; do
  for hf in osaka amsterdam; do
    grep -q "\"$tx\".*\"rule_set\": \"$hf\"" "$2" 2>/dev/null && continue
    timeout 900 python3 -I "$HERE/replay_sepolia.py" "$V" https://sepolia.gateway.tenderly.co "$tx" "$hf" "${3:-18802}" ${4:-} \
      | python3 -I -c 'import json,sys; [print(json.dumps({**json.loads(l), "inner": sys.argv[1], "post_fork": sys.argv[2] == "True"})) for l in sys.stdin]' "$inner" "$post" >> "$2"
  done
done < "$1"
