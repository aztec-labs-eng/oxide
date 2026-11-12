# ProveKit recovery result

**Recommendation: stop this pinned integration. Resume after the browser/native proof format, recursive verifier, and missing ACIR operations have compatible implementations.** The compatibility spike produced executable failures and a small browser proof. It did not demonstrate complete proof-only frozen-note recovery. There is no mobile acceptance result.

## Gates and evidence

| Test | Result | Evidence |
| --- | --- | --- |
| Build stable CPU WASM and small Noir circuit | Pass | Pinned v1 source, Rust target, prepared keys, artifact inventory |
| Prove and verify the small hiding proof in Chrome | Pass locally, five runs | `results/browser-smoke.json` |
| Reject altered claim, truncated proof, and malformed proof in WASM | Pass, each run | `negatives` in the browser result |
| Verify that browser proof with the stable native verifier | Fail | `results/saved-browser-proof-verify.log`: sumcheck equality failure |
| Generate and verify a native control proof | Pass | `results/v1-native-diagnostic-*.json`; this is not browser evidence |
| Export stable proof and use its Go wrapper | Fail before setup | `results/v1-wrap.log`; native control has the same wrapper failure |
| Export with current main | Fail unconditionally | `results/main-export.log` |
| Lower the unchanged refund artifact with stable v1 | Fail | Unsupported `MULTI_SCALAR_MUL` |
| Lower the unchanged refund artifact with main | Fail | Unsupported `EMBEDDED_CURVE_ADD` |
| Complete recovery, both proofs, wrapped payment | Not implemented after gate failures | No wrapper, augmented recovery circuit, or payment result |
| iPhone 13/Safari and Pixel 6/Chrome | Unverified | No devices or attributable process-memory measurements |
| Repository format and experiment lint | Pass | `repository-format-retry.json`, `repository-lint-retry.json` |

The initial browser run timed out at 300 seconds because the unbundled Rayon helper imported a directory as a JavaScript module. Its result is preserved in `browser-smoke-initial-module-failure.json`. Changing the generated helper to import the exact wasm-bindgen module resolved this loading failure. No native proof replaced this browser test.

## Compatibility

Main `a1354df03d6e40db0a22bbff81c74033cf694b43` disables recursive export until the Go verifier supports its zook commitment. Stable v1 `b70237803e8f381083120e76aee5f7f891793b0b` exports a proof format that its Go reader does not understand; its Rust and Go transcript primitives also differ. The documented v1.0.2 release has the same relevant export/Go source files. Neither inspected lowering handles all operations in the unchanged refund artifact. [COMPATIBILITY.md](COMPATIBILITY.md) gives exact pins, source links, format differences, supported operations, and the unresolved browser/native disagreement.

## Privacy configuration and costs

Stable v1 has a `WhirZkConfig` witness commitment, not a selectable standard mode. The inspected prover commits through `whir_zk` and adds random Spartan blinding coefficients; its keys bind that configuration. Main exposes `--witness-mode zk` and `standard`; this experiment never prepares or benchmarks standard mode. This verifies configuration selection, not an independent proof of zero knowledge. The stable build also warns that returned `FinalClaim` values are unused in the verifier. That warning needs a soundness review before any security claim; this spike does not establish exploitability.

The desktop host was macOS 15.7.4 on arm64 with Chrome 157.0.8103.52. The test used CPU WASM, one Rayon thread, localhost artifacts, a new proof worker per run, and a fresh browser context for the first run. Later runs were eligible for the same-page HTTP cache. This is not a cold WAN download or a physical-device cached-artifact benchmark.

| Small square circuit measurement | Observed value |
| --- | ---: |
| R1CS constraints / witnesses | 1 / 3 |
| Prover key / verifier key | 592 / 550 bytes |
| ProveKit WASM | 5,752,018 bytes |
| ACVM WASM / ABI WASM | 3,050,737 / 658,569 bytes |
| Runtime initialization | 14.4–17.5 ms |
| Artifact fetch | 1.36–2.01 ms |
| Key decode | 0.34–4.07 ms |
| Witness generation | 6.74–21.60 ms |
| Proving | 169.61–188.09 ms |
| Local verification | 23.31–30.04 ms |
| Total worker operation, including negative checks | 226.13–275.83 ms |
| Proof JSON | 378,814–381,586 bytes |

Proving is the largest measured stage for this small circuit. The backend imposes a minimum WHIR size, so one R1CS constraint does not imply a proportionately small proof. There is no measured dominant cost for complete recovery. R1CS constraints and BB gates are different units.

The HTTP log contains only static GET requests with no request bodies. The private smoke witness stayed in the worker; no recovery witness was loaded. The proof was retrieved by the local test driver for the wrapper attempt. This does not test a deployed wrapping service or prove absence of all information leakage. Proof-only delegated wrapping would expose the public claim, proof, circuit choice, request size, timing, and network metadata. Its zero-knowledge proof must hide the application witness even from the wrapper operator.

Whole-page/worker RAM is unmeasured. CLI resource counters in result files are process diagnostics and must not be used as the mobile memory result. Wrapper key loading, server queue/proving time, concurrency, request/response transport, Groth16 keys/proofs, recursive constraint count, Solidity gas, and submission-ready latency are all unmeasured. The one-note gate failed before capacities five and 20 could be measured. The unchanged BB circuit still has capacity 20 and 28 public fields; no smaller BB circuit was substituted.

## Trust surface and remaining work

The intended dual path shares Noir source and libraries, the frontend/compiler/ACIR, and possibly witness generation. A shared underconstraint can pass both backends. BB lowering/proving/verification and ProveKit lowering/proving/verification are separate implementations, but that does not establish complete independence or a quantified security gain. The ProveKit acceptance path also relies on its recursive verifier, the Groth16 setup and key binding, and Solidity integration. Both paths depend on correct snapshot selection, tree/hash encodings, public claim construction, registry assembly, and evidence availability. This spike changes none of the production trust guarantees.

The existing Noir proof checks frozen state, owner/key binding, note membership, nullifiers, unspentness, amount, and passkey/fallback authorization. The proposed augmented ProveKit circuit must also check authenticated creation effects, unique note derivation, bounded DA parsing, required nullifiers, withdrawal conditions, historical registration, signature anchors, and historical signatures. Those additions are not implemented here. [COVERAGE.md](COVERAGE.md) lists each check and its reference.

Before resuming application work, obtain a compatible hiding browser proof and recursive verifier, test browser/native agreement, reject a wrong inner key/circuit, and bind every one of the 28 fields through the wrapper. Pin the registry as a circuit/deployment constant and check it during assembly. Keep frozen roots public. Then port the full accepted evidence set, build the proof-only service and sequential BB/ProveKit workers, verify both actual proofs in escrow, and run the complete differential and payment suite. Do not use the upstream generic service as an allowlist: it accepts caller-selected circuits and artifact URLs.

Deposit refunds remain separate work. The prior measured frozen-deposit baseline is 242,072 BB gates with 12 public inputs; the unprocessed-deposit baseline is 121,165 gates with 10 public inputs. Reuse those measurements from `../gnark-recovery/results/noir-baseline.json`; neither path is implemented in ProveKit. They need their deposit derivations, snapshot/inbox boundaries, recipient/key binding, membership/nonmembership, amount, authorization, replay namespaces, and joint payment integration. Other outflows need a complete inventory and their historical approval and execution conditions.

Production work also includes timeout activation and finality, wallet recovery-evidence export, snapshot/path/signature retention, versioned artifact availability, production setup and verifier governance, and an audit of the complete statement, hints, hash/field encodings, recursion, and payment logic. Wrapper availability is a liveness concern separate from proof validity and witness privacy. No physical mobile target or larger batch qualifies on the evidence from this run.
