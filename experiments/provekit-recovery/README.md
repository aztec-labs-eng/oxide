# Delayed proof-only refund path spike

See [REPORT.md](REPORT.md) for the result, [REPORT.html](REPORT.html) for a portable reading copy, [COVERAGE.md](COVERAGE.md) for predicates, and [results/summary.json](results/summary.json) for machine-readable outcomes. The experiment includes an augmented one-note fallback recovery circuit, a measured library/Mavros signature comparison, CPU WASM tooling, and a local proof-only Groth16 wrapping service. The matched pipeline uses the compatibility patch described below. Earlier main-protocol and small-proof measurements remain separate.

Issue: [OX-2487](https://linear.app/aztec-labs/issue/OX-2487). OX-2483 and all prior gnark files are preserved; OX-914 remains canceled. No production files or deployments changed. The dual-verifier payment harness was removed from scope by the user. `INITIAL_*.md` and `results/initial-*.json` preserve the earlier compatibility-only result.

## Dependencies

Use the exact identities in `dependencies.json`, `library-dependencies.json`, `package-lock.json`, and `results/alternative-toolchains.json`. The tested host uses Node 24.15.0, Go 1.26.8, Python 3.14.6 (3.11+ required), Rust nightly-2026-03-04, wasm-bindgen 0.2.113, and Chrome 157.0.8103.52. Mavros uses Rust 1.96.0 and LLVM 22.1.4; its build failed with the selected nightly on ARM because of an upstream plotting dependency, then passed with stable Rust. Keep Aztec 6.0.0 unchanged.

`fetch.py` gets exact ProveKit/Mavros commits and checks dependency manifests. `check-library-pins.py` checks all five direct/transitive Noir library commits and rejects changed tracked source. Noir beta.26 accepts release tags, not commit IDs, in these git dependency declarations; the separate pin check is required before compiling. Dependencies are not symlinked from other worktrees.

```sh
bash run.sh deps
PROVEKIT_GO=/path/to/go1.26.8/bin/go bash run-alternatives.sh build
bash run-alternatives.sh signatures
bash run-alternatives.sh state
bash run-alternatives.sh recovery
bash run-alternatives.sh browser-recovery
```

`state` reproduces the earlier incomplete Mavros frozen-state variant. `recovery` compiles the augmented fallback statement with the Ethproofs-style library route, proves/verifies it, and runs the 42 recovery checks. All creation evidence bounds remain compiled in. `browser-recovery` builds the main CPU WASM backend and runs five local Chrome proofs in separate sequential workers. Private inputs are passed into the worker by the test driver, not served as static files. Static artifacts are served on loopback. A synthetic fixture is not a production wallet.

The signature comparison uses `compare-ecdsa.py`: same P-256 and secp256k1 vectors, 96 public byte fields, hiding configuration, five native prove/verify samples each, and independent OpenSSL signature checks. The P-256 browser run can be repeated by copying `library-p256.pkp`/`.pkv` to `artifacts/web-main/smoke.pkp`/`.pkv`, using `PROVEKIT_BROWSER_CASE=library-p256` and `PROVEKIT_BROWSER_INPUT=artifacts/library-p256-browser-input.json`. `build-browser.mjs` fixes a checked bundler-directory import in the generated Rayon helper. It does not change cryptographic code.

## Matched recovery pipeline

The starter-template command needs a matched Rust/Go proof protocol. Current main disables recursive export. `prepare-compatible.py` copies the older matched revision and applies the exact Noir beta.26 frontend backport in `patches/recursive-noir26.patch`, with its checked lockfile. It preserves the hiding WHIR/Spartan protocol. `prepare-wrapper.py --optimized` adds a separate, tested Go overlay that factors matrix sums, caches row bases, fixes domain parameters as constants, and checks exact PoW thresholds. It requires fresh wrapper keys. See [COMPATIBILITY.md](COMPATIBILITY.md) for the failure records and trust limits.

```sh
PROVEKIT_GO=/path/to/go1.26.8/bin/go bash run-compatible.sh build
bash run-compatible.sh recovery
bash run-compatible.sh browser
bash run-compatible.sh compile-wrapper
bash run-compatible.sh setup
```

`recovery` uses the pinned main CLI to compile the Noir source, then passes the resulting ACIR to the compatible backend. The compiler-control artifacts are not the recovery proving artifacts. All 42 fixture checks run against the compatible backend. `browser` produces five sequential CPU WASM proofs and exports the first saved proof for wrapping. `compile-wrapper` saves the public constraint system. `setup` performs development-only setup, proves, verifies, and exports the wrapper. It does not bypass commitment constraints. The original diagnostic `OXIDE_WRAPPER_CHECK_ONLY` cannot check this circuit because gnark supplies a key-dependent commitment during actual proving.

The measured compiled wrapper has 33,177,348 constraints and a roughly 3.8 GiB constraint-system file. These commands need a large server or workstation. `GOMEMLIMIT=18000000000` for compilation and `32000000000` for setup/service are the measured Go GC configurations, not a hard RAM limit. Do not treat it as the peak memory requirement. Use the report's measured process costs. Old and new keys must not be mixed.

Pin the files after setup, using the actual generated key names. `artifacts/wrap-recovery-bound` is the measured service binary with phase timers; a fresh `run-compatible.sh build` includes those timers in `artifacts/wrap-recovery`.

```sh
python3 wrapper-service.py pin \
  --inner-binary artifacts/recursive-noir26-src/target/release-fast/provekit-cli \
  --wrapper-binary artifacts/wrap-recovery \
  --inner-vk artifacts/recovery-compatible.pkv \
  --r1cs artifacts/recovery-compatible-r1cs.json \
  --config artifacts/recovery-compatible-browser-params.json \
  --ccs artifacts/recovery-compatible.ccs \
  --wrapper-pk artifacts/recovery-compatible-keys/PK_FILENAME.bin \
  --wrapper-vk artifacts/recovery-compatible-keys/VK_FILENAME.bin \
  --statement 'One-note fallback recovery with bounded creation evidence; registry 7' \
  --output artifacts/wrapper-recovery-manifest.json
python3 wrapper-service.py request \
  --manifest artifacts/wrapper-recovery-manifest.json \
  --proof artifacts/browser-recovery-compatible-proof.json \
  --output artifacts/wrapper-recovery-request.json
GOMEMLIMIT=32000000000 python3 wrapper-service.py serve --manifest artifacts/wrapper-recovery-manifest.json
```

**Full HTTP latency testing was stopped at the user request and is a future step only if requested.** The required browser-proof wrapping and 45 local wrapper checks already passed. To run that optional follow-up, create the independent browser proof used by the service test:

```sh
PROVEKIT_WEB_DIR=artifacts/web-compatible PROVEKIT_BROWSER_CASE=recovery-compatible-service PROVEKIT_BROWSER_RUNS=1 PROVEKIT_BROWSER_INPUT=artifacts/recovery-fallback-input.json node browser-test.mjs
```

In a second terminal, `check-recovery-wrapper.py` verifies the wrapper produced during setup and checks all 28 altered claims against actual Groth16 pairing verification. `check-recovery-wrapper.py --http` also submits a separately randomized recovery proof through HTTP with the same keys, checks malformed requests and service failure, and confirms that another request receives 503 while a job runs. Use `wrapper-service.py submit` with the recovery manifest/request to submit the saved browser proof. Returned wrappers are verified locally before saving.

The synthetic browser proof is handed from the test driver to the local CLI. This establishes the proof-only interface without a production wallet UI. The service has no application-witness input and uses the inner verifier artifact, not the prover artifact. Protocol configuration, circuit matrices, keys, compiled wrapper, and local binaries are pinned by the deployment manifest. No caller-defined circuit, key, or URL is accepted. The files remain public and replaceable by another compatible operator.

## Historical square-wrapper service

This is an execution baseline with the upstream domain-parameter and PoW gaps described in COMPATIBILITY.md. Use the corrected matched recovery pipeline above for this prototype. The old measurements remain useful, but they do not establish the full binding requirement.

The original smoke commands below use the square circuit at paired revision `98cc5cf1`. Keep them separate from the matched recovery commands above. The unadapted main-protocol proof remains incompatible. The pinned application matrices, inner key, protocol parameters, public-input count, and wrapper keys select the statement. There is no caller artifact URL or caller-supplied circuit definition.

For the smoke compiler on the measured macOS ARM host, download Noir `v1.0.0-beta.19` from the URL in `results/alternative-toolchains.json`, check its SHA-256, and extract it to `artifacts/nargo-beta19/`. Its exact compiler commit is `74d6be658e1ad252f87943292ba09bdd4da80bd4`. Other platforms need the corresponding pinned release asset and a new artifact identity.

```sh
bash run-alternatives.sh recursive-smoke
```

This performs development-only Groth16 setup and writes timestamped keys below `artifacts/recursive-smoke-keys`. The measured setup used about 21 GB peak RSS and wrote a 3.12 GB proving key. Use the actual generated key filenames in the following commands. Keep keys fixed across requests; never run setup to satisfy an arbitrary caller-selected circuit.

```sh
python3 wrapper-service.py pin \
  --inner-vk artifacts/recursive-smoke.pkv \
  --r1cs artifacts/recursive-r1cs.json \
  --config artifacts/recursive-params.json \
  --wrapper-pk artifacts/recursive-smoke-keys/PK_FILENAME.bin \
  --wrapper-vk artifacts/recursive-smoke-keys/VK_FILENAME.bin \
  --statement 'Synthetic square only; not recovery' \
  --output artifacts/wrapper-smoke-manifest.json
python3 wrapper-service.py request \
  --manifest artifacts/wrapper-smoke-manifest.json \
  --proof artifacts/recursive-smoke-proof.json \
  --output artifacts/wrapper-smoke-request.json
python3 wrapper-service.py serve --manifest artifacts/wrapper-smoke-manifest.json
```

In another terminal:

```sh
python3 wrapper-service.py submit \
  --manifest artifacts/wrapper-smoke-manifest.json \
  --request artifacts/wrapper-smoke-request.json \
  --output artifacts/wrapper-http-response.json
python3 wrapper-service.py verify \
  --manifest artifacts/wrapper-smoke-manifest.json \
  --request artifacts/wrapper-smoke-request.json \
  --response artifacts/wrapper-http-response.json
```

The `wrap` CLI uses the same path without HTTP. `submit` verifies the returned wrapper locally before saving it. With the server still running on port 8766, run the boundary checks:

```sh
python3 wrapper-service.py wrap \
  --manifest artifacts/wrapper-smoke-manifest.json \
  --request artifacts/wrapper-smoke-request.json \
  --output artifacts/wrapper-smoke-response.json
python3 check-wrapper.py
```

The checks test malformed requests/responses and a second independent inner proof using the same key. `prepare-wrapper.py` applies a Go build overlay that exports the already verified proof and adds response verification; it does not edit the pinned upstream tree or alter its constraints. The upstream HTTP endpoint only returns a status. The adapter returns the proof.

The local server allows one wrapping job at a time and returns 503 when busy. It logs status, byte counts and operation times. It requires no recovery witness or TEE key. It exposes public claims and network metadata. A snapshot deployment can run this API with separately provisioned wrapping workers. This is a removable experiment, not a production service.

## Results and validation

`measure.py` records command identities, timings, CPU counters, OS peak child RSS, exit codes, and log hashes. It writes repository-relative paths. `results/native-cli-memory-10.json` records ten fresh native proving processes and the mean OS maximum resident set. This follows the Ethproofs peak-RSS metric, but it is not browser page/worker memory; profile a browser or obtain World’s browser measurements before making mobile memory claims. `inventory.py` hashes the source/artifacts and checks the prior experiment's 100 files. Build trees are excluded. Regenerate the matched-pipeline report with `python3 summarize-compatible.py`, then `python3 write-compatible-report.py`, then `python3 render-report.py`. The older `summarize.py` describes the pre-compatibility campaign. The checked-in JSON keeps curated summaries, final measurements, and selected compatibility failures. Routine per-run JSON and logs are generated locally but are not part of the review artifact.

The old `run.sh reproduce` retains eight compatibility checks for the initial pins. Their passing status means the recorded failures were reproduced. The earlier frozen-refund artifact probes read the repository-pinned Aztec artifact without changing it. Missing main black-box lowering and broken release recursion are not evidence that pure-Noir libraries or Mavros cannot work.

Full passkey recovery, 5/20-note scaling, physical iPhone 13/Pixel 6 runs, total attributable browser RAM, cold WAN delivery, resident server performance, production setup, and audit remain open. No new Solidity contracts or payment harness were built.
