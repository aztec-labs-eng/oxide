#!/usr/bin/env bash
# Usage: probe_anvil.sh <foundry-bin-dir> <hardfork> [port]
# GLAM_FORK_MODE=0 runs anvil without fork mode (see bin/anvil).
# Runs the gas probe on a fresh local anvil and prints one JSON line per measured tx.
set -euo pipefail
BIN=$1; HF=$2; PORT=${3:-18600}
DIR=$(cd "$(dirname "$0")/probe" && pwd)
RPC=http://127.0.0.1:$PORT
GLAM_FOUNDRY_BIN=$BIN GLAM_HARDFORK=$HF "$(dirname "$0")/bin/anvil" --port "$PORT" --silent >/dev/null 2>&1 &
APID=$!; trap 'kill $APID' EXIT
for _ in $(seq 50); do "$BIN/cast" bn --rpc-url $RPC >/dev/null 2>&1 && break; sleep 0.1; done
FROM=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
send() { "$BIN/cast" send --rpc-url $RPC --unlocked --from $FROM --json "$@" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(int(r["gasUsed"],16), r.get("contractAddress") or "")'; }
create() { send --create "$@"; }
emit() { echo "{\"anvil\":\"$("$BIN/anvil" --version | head -1 | awk '{print $3}')\",\"hardfork\":\"$HF\",\"label\":\"$1\",\"gasUsed\":$2}"; }
BC=$(python3 -c "import json;print(json.load(open('$DIR/out/GasProbe.sol/GasProbe.json'))['bytecode']['object'])")
read g PROBE < <(create "$BC"); emit deploy_GasProbe $g
CODE=$("$BIN/cast" code --rpc-url $RPC $PROBE); emit code_bytes_GasProbe $(( (${#CODE} - 2) / 2 ))
BB=$(python3 -c "import json;print(json.load(open('$DIR/out/GasProbe.sol/GasProbe.json'.replace('GasProbe.json','Blob.json')))['bytecode']['object'])")
for sz in 0 1024 8192; do read g _ < <(create "$BB$("$BIN/cast" abi-encode 'f(uint256)' $sz | cut -c3-)"); emit "blob_$sz" $g; done
read g _ < <(send $PROBE 'noop()'); emit noop $g
for n in 0 1 10 50; do read g _ < <(send $PROBE 'grow(uint256,uint256)' $((1000000*(n+1))) $n); emit "grow_$n" $g; done
read g _ < <(send $PROBE 'seed(uint256,uint256)' 500 50); emit seed_50 $g
for m in 0 1 10 50; do read g _ < <(send $PROBE 'reset(uint256,uint256)' 500 $m); emit "reset_$m" $g; done
read g _ < <(send $PROBE 'seed(uint256,uint256)' 900 50); emit seed2_50 $g
for m in 1 10; do read g _ < <(send $PROBE 'clear(uint256,uint256)' $((900 + m * 2)) $m); emit "clear_$m" $g; done
read g _ < <(send $PROBE 'pay(address)' 0x00000000000000000000000000000000000bEEF1 --value 1); emit pay_new $g
read g _ < <(send $PROBE 'pay(address)' 0x00000000000000000000000000000000000bEEF1 --value 1); emit pay_existing $g
read g _ < <(send 0x00000000000000000000000000000000000bEEF2 --value 1); emit transfer_new $g
read g _ < <(send 0x00000000000000000000000000000000000bEEF2 --value 1); emit transfer_existing $g
NOOP=$("$BIN/cast" calldata 'noop()')
read g _ < <(send $PROBE "$NOOP$(python3 -c 'print("ff"*4096)')"); emit noop_4096_nonzero $g
read g _ < <(send $PROBE "$NOOP$(python3 -c 'print("00"*4096)')"); emit noop_4096_zero $g
G50=$("$BIN/cast" calldata 'grow(uint256,uint256)' 7000000 50)
read g _ < <(send $PROBE "$G50$(python3 -c 'print("ff"*4096)')"); emit grow_50_cd4096_nonzero $g
G50=$("$BIN/cast" calldata 'grow(uint256,uint256)' 8000000 50)
read g _ < <(send $PROBE "$G50$(python3 -c 'print("00"*4096)')"); emit grow_50_cd4096_zero $g
