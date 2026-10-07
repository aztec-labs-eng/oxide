#!/usr/bin/env bash
# Run one e2e suite on one code point and one rule set, and record every L1 tx.
# Usage: run_suite.sh <main|next|v6|fp> <osaka|amsterdam> <suite> <run-index> [fork-mode 1|0] [anvil-bin-dir]
# <suite> is a jest path pattern, for example account or e2e_tipped_withdrawal/.
# Output: results/raw/<cp>/<hardfork>[-nofork]/run<k>/<suite>.<pid>.jsonl and results/logs/.
set -euo pipefail
CP=$1; HF=$2; SUITE=$3; RUN=$4; FORK_MODE=${5:-1}; FBIN=${6:-}
HERE=$(cd "$(dirname "$0")" && pwd)
WT=$(cd "$HERE/../../oxide-glam-$CP" && pwd)
FBIN=${FBIN:-$(cd "$HERE/../../glam-gas-tools/foundry-v1.8.5/bin" && pwd)}
VER=$(sed -n 's/^AZTEC_TOOLCHAIN_VERSION="\(.*\)"/\1/p' "$WT/aztec-toolchain.sh")
export PATH="$HOME/.aztec/versions/$VER/bin:$PATH"
SHA=$(git -C "$WT" rev-parse HEAD)
TAG=$HF; [ "$FORK_MODE" = 1 ] || TAG=$HF-nofork
[ "$FBIN" = "$(cd "$HERE/../../glam-gas-tools/foundry-v1.8.5/bin" && pwd)" ] || TAG=$TAG-$(basename "$(dirname "$FBIN")")
SNAME=$(echo "$SUITE" | tr '/' '_' | sed 's/_$//')
REC="$HERE/results/raw/$CP/$TAG/run$RUN"
LOGS="$HERE/results/logs/$CP/$TAG/run$RUN"
mkdir -p "$REC" "$LOGS"
rm -f "$REC/$SNAME".*.jsonl
ANVIL_VERSION=$("$FBIN/anvil" --version | head -2 | tr '\n' ' ')
export FORGE_BIN="$HERE/bin/forge" GLAM_FORGE_REAL="$HOME/.aztec/versions/$VER/internal-bin/forge"
# Aztec's ReadOnlyL1TxUtils.simulate reads the block-level eth_simulateV1 gasUsed. On Amsterdam that is
# max(regular, state) gas, below the tx gas, so propose limits are too low. Testnet used this env var.
export L1_GAS_LIMIT_BUFFER_PERCENTAGE=${L1_GAS_LIMIT_BUFFER_PERCENTAGE:-100}
export ANVIL_BIN="$HERE/bin/anvil" GLAM_FOUNDRY_BIN="$FBIN" GLAM_HARDFORK="$HF" GLAM_FORK_MODE="$FORK_MODE"
export GLAM_RECORD_DIR="$REC" GLAM_SUITE="$SNAME"
case "$SUITE" in
  *name_resolution*|*resolver_service*) export GLAM_CALL_SELECTORS=0x9061b923,0xf4d4d2f8 ;;
esac
export GLAM_META=$(python3 -I -c 'import json,sys; print(json.dumps(dict(zip(["code_point","sha","hardfork","suite","run","aztec","anvil","fork_mode"], sys.argv[1:]))))' "$CP" "$SHA" "$HF" "$SUITE" "$RUN" "$VER" "$ANVIL_VERSION" "$FORK_MODE")
start=$(date +%s)
set +e
(cd "$WT/yarn-project" && yarn workspace @oxide/end-to-end run test:e2e "$SUITE") >"$LOGS/$SNAME.log" 2>&1
rc=$?
set -e
for _ in $(seq 600); do pgrep -f "recorder.py .*$REC/" >/dev/null || break; sleep 1; done
echo "{\"code_point\":\"$CP\",\"hardfork\":\"$TAG\",\"suite\":\"$SUITE\",\"run\":$RUN,\"exit\":$rc,\"seconds\":$(( $(date +%s) - start ))}" | tee -a "$HERE/results/runs.jsonl"
exit $rc
