#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
cli=upstream/target/release-fast/provekit-cli
mavros=artifacts/mavros-build/release/mavros
recursive=upstream-recursive/target/release-fast/provekit-cli
go_cmd="${PROVEKIT_GO:-go}"
case "${1:-}" in
  build)
    python3 fetch.py
    python3 check-library-pins.py
    rustup toolchain install 1.96.0 --profile minimal
    (cd upstream && cargo +nightly-2026-03-04 build --locked --profile release-fast -p provekit-cli)
    LLVM_SYS_221_PREFIX="${LLVM_SYS_221_PREFIX:-/opt/homebrew/opt/llvm@22}" cargo +1.96.0 build --locked --release --manifest-path upstream-mavros/Cargo.toml -p mavros-compiler --bin mavros --target-dir artifacts/mavros-build
    (cd upstream-recursive && cargo +nightly-2026-03-04 build --locked --profile release-fast -p provekit-cli)
    python3 prepare-wrapper.py
    (cd upstream-recursive/recursive-verifier && "$go_cmd" build -mod=readonly -overlay ../../artifacts/wrapper-overlay/overlay.json -o ../../artifacts/wrap-service ./cmd/cli)
    ;;
  signatures)
    python3 check-library-pins.py
    for pair in 'p256 secp256r1' 'k1 secp256k1'; do
      read -r name curve <<< "$pair"
      python3 measure.py "library-$name-prepare-reproduced" "$cli" prepare "circuits/library_$curve" --hash skyscraper --witness-mode zk --pkp "artifacts/library-$name.pkp" --pkv "artifacts/library-$name.pkv"
      python3 measure.py "mavros-$name-public-compile-reproduced" env RUST_LOG=info "$mavros" compile "circuits/mavros_$curve" --r1cs-output "artifacts/mavros-$name-public.r1cs" --binary-output "artifacts/mavros-$name-public.json"
      python3 measure.py "mavros-$name-public-prepare-reproduced" "$cli" prepare --compiler mavros "artifacts/mavros-$name-public.json" --r1cs "artifacts/mavros-$name-public.r1cs" --hash skyscraper --witness-mode zk --pkp "artifacts/mavros-$name-public.pkp" --pkv "artifacts/mavros-$name-public.pkv"
    done
    python3 compare-ecdsa.py
    ;;
  state)
    python3 adapt-fallback-fixture.py
    python3 measure.py mavros-fallback-compile-reproduced env RUST_LOG=info "$mavros" compile circuits/frozen_state_fallback --r1cs-output artifacts/fallback.r1cs --binary-output artifacts/fallback.json
    python3 measure.py mavros-fallback-prepare-reproduced "$cli" prepare --compiler mavros artifacts/fallback.json --r1cs artifacts/fallback.r1cs --hash skyscraper --witness-mode zk --pkp artifacts/fallback.pkp --pkv artifacts/fallback.pkv
    python3 measure.py mavros-fallback-prove-reproduced "$cli" prove -p artifacts/fallback.pkp -i artifacts/fallback-input.toml -o artifacts/fallback-proof.json
    python3 measure.py mavros-fallback-verify-reproduced "$cli" verify -v artifacts/fallback.pkv --proof artifacts/fallback-proof.json
    python3 measure.py mavros-p256-private-compile-reproduced "$mavros" compile upstream-mavros/noir_tests/ecdsa_secp256r1_constrained --r1cs-output artifacts/p256.r1cs --binary-output artifacts/p256.json
    "$cli" prepare --compiler mavros artifacts/p256.json --r1cs artifacts/p256.r1cs --hash skyscraper --witness-mode zk --pkp artifacts/p256.pkp --pkv artifacts/p256.pkv
    "$cli" prove -p artifacts/p256.pkp -i upstream-mavros/noir_tests/ecdsa_secp256r1_constrained/Prover.toml -o artifacts/p256-proof.json
    python3 check-mavros.py
    ;;
  recovery)
    python3 check-library-pins.py
    python3 adapt-recovery-fixture.py
    python3 measure.py recovery-fallback-prepare-reproduced "$cli" prepare circuits/recovery_fallback --hash skyscraper --witness-mode zk --pkp artifacts/recovery-fallback.pkp --pkv artifacts/recovery-fallback.pkv
    python3 measure.py recovery-fallback-prove-reproduced "$cli" prove -p artifacts/recovery-fallback.pkp -i artifacts/recovery-fallback-input.toml -o artifacts/recovery-fallback-proof.json
    python3 measure.py recovery-fallback-verify-reproduced "$cli" verify -v artifacts/recovery-fallback.pkv --proof artifacts/recovery-fallback-proof.json
    python3 check-recovery.py
    ;;
  browser-recovery)
    (cd upstream && cargo +nightly-2026-03-04 build --locked --profile release-fast --target wasm32-unknown-unknown -p provekit-wasm -Z build-std=panic_abort,std)
    wasm-bindgen --target web --out-dir artifacts/web-main/pkg upstream/target/wasm32-unknown-unknown/release-fast/provekit_wasm.wasm
    cp artifacts/recovery-fallback.pkp artifacts/web-main/smoke.pkp
    cp artifacts/recovery-fallback.pkv artifacts/web-main/smoke.pkv
    PROVEKIT_WEB_DIR=artifacts/web-main node build-browser.mjs
    PROVEKIT_WEB_DIR=artifacts/web-main PROVEKIT_BROWSER_CASE=recovery-fallback PROVEKIT_BROWSER_INPUT=artifacts/recovery-fallback-input.json node browser-test.mjs
    ;;
  recursive-smoke)
    (cd smoke && ../artifacts/nargo-beta19/nargo compile --force)
    "$recursive" prepare smoke/target/smoke.json --hash skyscraper --pkp artifacts/recursive-smoke.pkp --pkv artifacts/recursive-smoke.pkv
    "$recursive" prove artifacts/recursive-smoke.pkp smoke/Prover.toml --out artifacts/recursive-smoke-proof.json
    "$recursive" verify artifacts/recursive-smoke.pkv artifacts/recursive-smoke-proof.json
    "$recursive" generate-gnark-inputs artifacts/recursive-smoke.pkv artifacts/recursive-smoke-proof.json --params artifacts/recursive-params.json --r1cs artifacts/recursive-r1cs.json
    OXIDE_WRAPPER_OUTPUT="$PWD/artifacts/recursive-response.json" python3 measure.py recursive-smoke-wrap-reproduced artifacts/wrap-service --config artifacts/recursive-params.json --r1cs artifacts/recursive-r1cs.json --saveKeys artifacts/recursive-smoke-keys
    ;;
  *) echo "Usage: $0 {build|signatures|state|recovery|browser-recovery|recursive-smoke}" >&2; exit 2 ;;
esac
