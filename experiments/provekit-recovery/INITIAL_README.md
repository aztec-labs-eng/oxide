# ProveKit frozen-note recovery spike

**Result: stop at the compatibility gate. Complete recovery is not implemented.** The small CPU WASM proof verifies in the browser. Both inspected ProveKit revisions fail required integration tests. See [REPORT.md](REPORT.md), [COVERAGE.md](COVERAGE.md), and [results/summary.json](results/summary.json).

Tracking issue: [OX-2487](https://linear.app/aztec-labs/issue/OX-2487). This follows [OX-2483](https://linear.app/aztec-labs/issue/OX-2483). OX-914 remains canceled. The prior gnark experiment and its measurements are preserved. No production circuit, contract, enclave module, or deployment pipeline changed. No contract was deployed.

## Reproduce

Use Node 24.15.0, Go 1.26.8, Python 3.11 or later, and the repository's Aztec 6.0.0 installation. The two ProveKit revisions use Rust nightly-2026-03-04. Install `wasm-bindgen-cli` version 0.2.113 with `cargo +nightly-2026-03-04 install wasm-bindgen-cli --version 0.2.113 --locked` if needed. `dependencies.json`, both upstream Cargo locks and Go sums, the probe Cargo locks, and `package-lock.json` identify the dependencies. No dependency is linked from another worktree.

Run from this directory:

```sh
bash run.sh deps
PROVEKIT_GO=/path/to/go1.26.8/bin/go bash run.sh build
bash run.sh prepare
bash run.sh browser
bash run.sh wrap
```

`wrap` must exit with an error for these pins. It uses the actual browser proof and prepared public prover artifact. The stable exporter requires `.pkp`, which holds the circuit and witness instructions, but contains no application witness. It exports the public R1CS and the proof transcript. The Go CLI rejects the resulting format before setup or proving. It does not produce a Groth16 proof or a Solidity verifier.

`browser` requires local Google Chrome. It serves only `artifacts/web` on a temporary loopback port, uses one CPU Rayon worker, and terminates the containing proof worker after each run. It records five synthetic square-circuit trials and rejects altered public inputs, truncated proofs, and malformed proofs. The generated Rayon helper needs an explicit module file in place of its bundler directory import; `build-browser.mjs` makes and checks this adaptation. No WebGPU is used.

The saved `fixtures/smoke-proof.json` came from the first successful browser run. Its keys are saved beside it. These fixtures contain a synthetic public square and a hiding proof, not private recovery evidence. The private smoke input is the public test value in `smoke/Prover.toml`. Reproduce the recorded failures without a browser:

```sh
bash run.sh reproduce
bash run.sh inventory
```

`reproduce` checks exact errors and exit codes. A passing reproduction means the failures were reproduced; it does not mean recovery passed. It also generates and verifies a native control proof. Native runs are labeled diagnostic controls and do not count as browser results. The native verifier rejects the saved browser proof, which is a separate unresolved integration failure.

The refund probes read the existing `noir-projects/frozen_notes_refund/target/frozen_notes_refund.json`. They do not rebuild or change it. If this artifact is absent, build it with `./noir-projects/bootstrap.sh frozen_notes_refund` from the repository root. Follow the repository bootstrap requirements on a new worktree. Compare the artifact hash with `results/baseline.json`; a different artifact is a new test input.

## Files and limits

`PLAN.md` is the short plan used in this run. `probe/` and `probe-main/` test the unchanged refund artifact against each pinned lowering implementation. `measure.py` saves commands, exit codes, timings, process resource counters, and logs. `results/inventory.json` binds sources and artifacts to hashes and checks the prior experiment's 100 source/result files. `fixtures/recovery-fixture-manifest.json` inventories the existing positive and negative recovery fixtures for the next implementation; they were not proved with ProveKit.

The browser source is in `yarn-project/experiments/src/provekit-recovery/`. There is no complete recovery circuit, sequential BB/recovery-ProveKit flow, wrapping HTTP service, or payment harness in this result. Adding stubs for these stages would not establish proof validity or privacy. The corresponding Solidity experiment directories were not created because no compatible wrapper was produced.

No physical iPhone 13 or Pixel 6 was connected. Total attributable page/worker memory, mobile acceptance, cold network download, complete recovery costs, server proving costs, and L1 gas remain unverified. The existing gnark costs are measurements of that implementation and are not lower bounds for ProveKit.
