#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
spike_dir="$PWD"
go_cmd="${PROVEKIT_GO:-go}"
rust_toolchain="nightly-2026-03-04"
case "${1:-}" in
  fetch) python3 fetch.py ;;
  deps)
    python3 fetch.py
    rustup toolchain install "$rust_toolchain" --profile minimal --component rust-src --component rustfmt --target wasm32-unknown-unknown
    npm ci --ignore-scripts --no-audit --no-fund
    ;;
  build)
    python3 fetch.py
    test "$(wasm-bindgen --version)" = "wasm-bindgen 0.2.113"
    test "$("$go_cmd" version | awk '{print $3}')" = "go1.26.8"
    mkdir -p artifacts/web
    (cd upstream && cargo +"$rust_toolchain" build --locked --profile release-fast -p provekit-cli)
    (cd upstream-v1 && cargo +"$rust_toolchain" build --locked --profile release-fast -p provekit-cli)
    (cd upstream-v1 && cargo +"$rust_toolchain" build --locked --profile release-fast --target wasm32-unknown-unknown -p provekit-wasm -Z build-std=panic_abort,std)
    cargo +"$rust_toolchain" build --locked --release --manifest-path probe/Cargo.toml --target-dir upstream-v1/target
    cargo +"$rust_toolchain" build --locked --release --manifest-path probe-main/Cargo.toml --target-dir upstream/target
    (cd upstream-v1/recursive-verifier && "$go_cmd" build -mod=readonly -o "$spike_dir/artifacts/wrap-v1" ./cmd/cli)
    wasm-bindgen --target web --out-dir artifacts/web/pkg upstream-v1/target/wasm32-unknown-unknown/release-fast/provekit_wasm.wasm
    ;;
  prepare)
    python3 measure.py v1-smoke-prepare upstream-v1/target/release-fast/provekit-cli prepare smoke --pkp artifacts/web/smoke.pkp --pkv artifacts/web/smoke.pkv --target-dir artifacts/noir
    node build-browser.mjs
    ;;
  browser) node browser-test.mjs ;;
  wrap)
    python3 measure.py v1-export upstream-v1/target/release-fast/provekit-cli generate-gnark-inputs artifacts/web/smoke.pkp artifacts/browser-proof.json --params artifacts/v1-params.json --r1cs artifacts/v1-r1cs.json
    python3 measure.py v1-wrap artifacts/wrap-v1 --config artifacts/v1-params.json --r1cs artifacts/v1-r1cs.json
    ;;
  reproduce) python3 reproduce.py ;;
  inventory) python3 inventory.py ;;
  *) echo "Usage: $0 {fetch|deps|build|prepare|browser|wrap|reproduce|inventory}" >&2; exit 2 ;;
esac
