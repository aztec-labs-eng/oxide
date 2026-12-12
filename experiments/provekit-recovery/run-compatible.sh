#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
spike_dir="$PWD"
cli=artifacts/recursive-noir26-src/target/release-fast/provekit-cli
source_dir=artifacts/recursive-noir26-src
go_cmd="${PROVEKIT_GO:-go}"
case "${1:-}" in
  build)
    python3 fetch.py
    python3 prepare-compatible.py
    test "$(wasm-bindgen --version)" = "wasm-bindgen 0.2.113"
    test "$("$go_cmd" version | awk '{print $3}')" = "go1.26.8"
    (cd upstream && cargo +nightly-2026-03-04 build --locked --profile release-fast -p provekit-cli)
    (cd "$source_dir" && cargo +nightly-2026-03-04 build --locked --profile release-fast -p provekit-cli)
    (cd "$source_dir" && cargo +nightly-2026-03-04 build --locked --profile release-fast --target wasm32-unknown-unknown -p provekit-wasm -Z build-std=panic_abort,std)
    python3 prepare-wrapper.py --optimized
    (cd upstream-recursive/recursive-verifier && "$go_cmd" test -mod=readonly -overlay ../../artifacts/wrapper-overlay-recovery/overlay.json ./app/circuit -run TestOxide -count=1)
    (cd upstream-recursive/recursive-verifier && "$go_cmd" build -mod=readonly -overlay ../../artifacts/wrapper-overlay-recovery/overlay.json -o ../../artifacts/wrap-recovery ./cmd/cli)
    ;;
  recovery)
    python3 check-library-pins.py
    python3 adapt-recovery-fixture.py
    upstream/target/release-fast/provekit-cli prepare circuits/recovery_fallback --hash skyscraper --witness-mode zk --pkp artifacts/recovery-compiler-control.pkp --pkv artifacts/recovery-compiler-control.pkv
    python3 measure.py recovery-compatible-prepare-reproduced "$cli" prepare circuits/recovery_fallback/target/recovery_fallback.json --hash skyscraper --pkp artifacts/recovery-compatible.pkp --pkv artifacts/recovery-compatible.pkv
    python3 measure.py recovery-compatible-prove-reproduced "$cli" prove artifacts/recovery-compatible.pkp artifacts/recovery-fallback-input.toml --out artifacts/recovery-compatible-proof.json
    "$cli" verify artifacts/recovery-compatible.pkv artifacts/recovery-compatible-proof.json
    python3 check-recovery.py --compatible
    ;;
  browser)
    wasm-bindgen --target web --out-dir artifacts/web-compatible/pkg "$source_dir/target/wasm32-unknown-unknown/release-fast/provekit_wasm.wasm"
    cp artifacts/recovery-compatible.pkp artifacts/web-compatible/smoke.pkp
    cp artifacts/recovery-compatible.pkv artifacts/web-compatible/smoke.pkv
    PROVEKIT_WEB_DIR=artifacts/web-compatible node build-browser.mjs
    PROVEKIT_WEB_DIR=artifacts/web-compatible PROVEKIT_BROWSER_CASE=recovery-compatible PROVEKIT_BROWSER_INPUT=artifacts/recovery-fallback-input.json node browser-test.mjs
    "$cli" verify artifacts/recovery-compatible.pkv artifacts/browser-recovery-compatible-proof.json
    "$cli" generate-gnark-inputs artifacts/recovery-compatible.pkv artifacts/browser-recovery-compatible-proof.json --params artifacts/recovery-compatible-browser-params.json --r1cs artifacts/recovery-compatible-r1cs.json
    ;;
  compile-wrapper)
    OXIDE_WRAPPER_COMPILE_ONLY=1 GOMEMLIMIT=18000000000 python3 measure.py recovery-compatible-wrapper-compile-reproduced artifacts/wrap-recovery --config artifacts/recovery-compatible-browser-params.json --r1cs artifacts/recovery-compatible-r1cs.json --ccs artifacts/recovery-compatible.ccs
    ;;
  setup)
    OXIDE_WRAPPER_CCS="$spike_dir/artifacts/recovery-compatible.ccs" OXIDE_WRAPPER_OUTPUT="$spike_dir/artifacts/recovery-compatible-response.json" GOMEMLIMIT=32000000000 python3 measure.py recovery-compatible-groth16-setup-reproduced artifacts/wrap-recovery --config artifacts/recovery-compatible-browser-params.json --r1cs artifacts/recovery-compatible-r1cs.json --saveKeys artifacts/recovery-compatible-keys
    ;;
  *) echo "Usage: $0 {build|recovery|browser|compile-wrapper|setup}" >&2; exit 2 ;;
esac
