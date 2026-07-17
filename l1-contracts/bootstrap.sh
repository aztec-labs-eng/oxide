#!/usr/bin/env bash
# Builds the L1 contracts and (re)generates the Solidity verifiers under src/generated/
# (the three refund verifiers + the resolver verifier). ResolverVerifier.sol is untracked build output; what the
# AccountRegistry deploys is the committed src/pinned/PinnedResolverVerifier.sol, rewritten only by
# noir-projects/resolver_circuit/repin.sh.
#
# Usage:
#   ./bootstrap.sh                  # deps + generate + build (default)
#   ./bootstrap.sh build            # forge build only
#   ./bootstrap.sh deps             # submodule init + yarn install only
#   ./bootstrap.sh generate         # regenerate src/generated/*Verifier.sol only
#   ./bootstrap.sh gas-model        # measure raw slices to generated/, fold to config/oxide_subsidy_gas_model.json
#   ./bootstrap.sh subsidy-coverage # regenerate the generated/subsidy_coverage.json diagnostic (built project)
#   ./bootstrap.sh format           # `forge fmt` — apply the [fmt] config in foundry.toml
#   ./bootstrap.sh format --check   # `forge fmt --check` — exits non-zero if anything is unformatted
#   ./bootstrap.sh test             # `forge test` — runs every Solidity test under test/
#   ./bootstrap.sh clean            # `git clean -ffdx .` — nuke every untracked path under l1-contracts/
#   ./bootstrap.sh clean-lite       # remove forge artifacts + generated verifiers (no git, no submodules)
set -euo pipefail

cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
NM="$PWD/node_modules"

# forge build / generate / test all resolve sources from node_modules (@aztec/l1-artifacts, @oz5)
# and shell out to bb (@aztec/bb.js). When a caller runs one of those directly (e.g. CI's
# per-toolchain jobs) without `deps` first, install on demand. Idempotent: a no-op once populated.
ensure_node_modules() {
  [ -d "$NM/@aztec/l1-artifacts" ] || { echo "==> yarn install (node_modules missing)"; yarn install; }
}

deps() {
  # The nitro-validator submodule provides the @nitro-validator/* primitives the forked CertManager /
  # NitroValidator import, and its nested solidity-lib provides @solarity/*. --recursive pulls the nest.
  echo "==> git submodule update --init --recursive lib/nitro-validator"
  git submodule update --init --recursive lib/nitro-validator

  # @aztec/l1-artifacts (Solidity sources + transitive OZ/forge-std), @openzeppelin/contracts (the
  # audited WebAuthn the registry uses), and @aztec/bb.js (provides ./node_modules/.bin/bb) are declared
  # in package.json. yarn short-circuits warm runs and re-resolves when package.json / yarn.lock drift.
  echo "==> yarn install (populating node_modules for @aztec/l1-artifacts + bb + @oz5)"
  yarn install
}

build() {
  ensure_node_modules
  echo "==> forge build"
  # Verifier contracts are too close to the EIP-170 runtime cap so we use the `--sizes` arg here to make compilation
  # fail if we hit the limit.
  forge build --sizes
}

# Generates a Solidity verifier for one circuit from the vk produced by `noir-projects/bootstrap.sh`. Args:
#   $1 - vk path (under noir-projects/<pkg>/target/keys/vk)
#   $2 - output Solidity path (under src/generated/)
#   $3 - human-readable label used in echoes
#   $4 - extra bb flags (the refund verifiers pass --disable_zk; the resolver verifier keeps zk on)
#
# Each generated file is fully self-contained (its own libraries + abstract BaseHonkVerifier + concrete
# `HonkVerifier` contract). The `HonkVerifier` exposes `verify(bytes proof, bytes32[] publicInputs) -> bool`
# — the @aztec IVerifier the portal (refund routes) and the registry (resolver) are wired against.
generate_verifier() {
  local VK="$1"
  local OUT="$2"
  local LABEL="$3"
  local EXTRA="${4:-}"
  local BB="${BB:-$NM/.bin/bb}"

  test -x "$BB" || { echo "bb not found at $BB; run 'yarn install' in l1-contracts/ first" >&2; exit 1; }

  if [ ! -f "$VK" ]; then
    echo "Error: vk not found at $VK." >&2
    echo "Run noir-projects/bootstrap.sh first to produce the $LABEL vk." >&2
    exit 1
  fi

  mkdir -p "$(dirname "$OUT")"

  # --scheme ultra_honk matches the scheme used to write the vk. The refund routes pass --disable_zk
  # (no need to hide the proof on-chain; dropping zk shrinks the proof and gas).
  echo "==> Generating $LABEL ($OUT)"
  "$BB" write_solidity_verifier --scheme ultra_honk $EXTRA -k "$VK" -o "$OUT"

  echo "Wrote $OUT"
}

generate() {
  ensure_node_modules
  # Regenerate the TS + Solidity mirrors of constants.nr
  echo "==> Generating shared constants (OxideConstants.gen.sol + oxide_constants.gen.ts)"
  node "$ROOT/yarn-project/oxide-lib/scripts/gen_constants.mjs"
  generate_verifier \
    "${FROZEN_NOTES_REFUND_VK:-$ROOT/noir-projects/frozen_notes_refund/target/keys/vk}" \
    src/generated/FrozenNotesRefundVerifier.sol \
    FrozenNotesRefundVerifier --disable_zk
  generate_verifier \
    "${FROZEN_DEPOSIT_REFUND_VK:-$ROOT/noir-projects/frozen_deposit_refund/target/keys/vk}" \
    src/generated/FrozenDepositRefundVerifier.sol \
    FrozenDepositRefundVerifier --disable_zk
  generate_verifier \
    "${UNPROCESSED_DEPOSIT_REFUND_VK:-$ROOT/noir-projects/unprocessed_deposit_refund/target/keys/vk}" \
    src/generated/UnprocessedDepositRefundVerifier.sol \
    UnprocessedDepositRefundVerifier --disable_zk
  generate_verifier \
    "${RESOLVER_VK:-$ROOT/noir-projects/resolver_circuit/target/keys/vk}" \
    src/generated/ResolverVerifier.sol \
    ResolverVerifier
}

# Runs `forge fmt` against this package. The `[fmt]` block in `foundry.toml` (2-space indent,
# 120-char wrap, ignore `**/generated/**/*.sol`) is what governs the output. Pass `--check` to
# fail without writing — the same shape `yarn-project/bootstrap.sh format` exposes for CI.
format() {
  if [ "${1:-}" = "--check" ]; then
    echo "==> forge fmt --check"
    forge fmt --check
  else
    echo "==> forge fmt"
    forge fmt
  fi
}

# Runs the full Solidity test suite. `forge test` resolves test paths via foundry.toml.
test_cmd() {
  ensure_node_modules
  echo "==> forge test"
  forge test "$@"
}

# Regenerates the gas model: measures the raw slices into generated/, then folds them into the committed
# simplified config (config/oxide_subsidy_gas_model.json) the on-chain manager consumes.
gas_model() {
  ensure_node_modules
  echo "==> Measuring raw gas models -> generated/{pool,oxide_portal,withdrawal_subsidy}_gas_model.json"
  node "$PWD/script/measure_gas_models.mjs" "$PWD/generated"
  echo "==> Folding -> config/oxide_subsidy_gas_model.json"
  node "$PWD/script/fold_gas_model.mjs" "$PWD/generated" "$PWD/config/oxide_subsidy_gas_model.json"
}

# Regenerates the subsidy-coverage diagnostic (generated/subsidy_coverage.json) measured against the committed models.
subsidy_coverage() {
  ensure_node_modules
  echo "==> Regenerating generated/subsidy_coverage.json (subsidy coverage vs the committed models)"
  node "$PWD/script/measure_subsidy_coverage.mjs" "$PWD/generated/subsidy_coverage.json"
}

clean_lite() {
  echo "==> Cleaning forge artifacts + generated verifiers"
  rm -rf out cache src/generated
}

clean() {
  echo "==> git clean -ffdx . (untracked + ignored, scoped to l1-contracts/)"
  git clean -ffdx .
}

cmd="${1:-all}"
shift || true

case "$cmd" in
  all)        deps; generate; build ;;
  deps)       deps ;;
  build)      build ;;
  generate)   generate ;;
  gas-model)  gas_model ;;
  subsidy-coverage) subsidy_coverage ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean)      clean ;;
  clean-lite) clean_lite ;;
  *)
    echo "Unknown target: $cmd" >&2
    echo "Usage: $0 [all|deps|build|generate|gas-model|subsidy-coverage|format [--check]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
