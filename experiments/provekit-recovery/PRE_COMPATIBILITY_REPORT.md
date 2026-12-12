# ProveKit recovery spike

**Recommendation: continue with the library-based Noir route and delegated gnark/Groth16 wrapping. Defer more frontend optimization.** A bounded one-note fallback recovery circuit now includes historical creation evidence and produces valid hiding proofs in both native code and desktop CPU WASM. A separate small hiding proof was wrapped successfully through the local service. These results do not yet form one complete browser-to-wrapper recovery flow.

The user removed the dual-verifier payment harness from scope. No production circuit, enclave, contract, or deployment pipeline changed. The prior gnark experiment and measurements are preserved. Track the work in [OX-2487](https://linear.app/aztec-labs/issue/OX-2487), related to OX-2483 and canceled OX-914. The earlier compatibility-only findings are retained in `INITIAL_REPORT.md`; the broader stop recommendation there is superseded.

## What passed

- The `recovery_fallback` Noir circuit checks frozen state, ownership, fallback authorization, authenticated creation effects, unique-note derivation, bounded DA extraction, required nullifiers and withdrawals, historical signer registration, anchor membership, and the historical secp256k1 signature. It retains the 28-field claim and fixes the experimental registry to address 7. The assembler rejects another registry.
- Both the Ethproofs-style library route and Mavros produce and verify native hiding proofs for P-256 and secp256k1. The same vectors and public-input layout were used. Eighty checks passed, including OpenSSL controls, invalid scalars/signatures/keys/messages, low-S policy, and changed public claims.
- The library P-256 circuit passed five CPU WASM runs in desktop Chrome. The native verifier also accepted the browser proof. Each run rejected changed public inputs, malformed proofs, and truncated proofs.
- The older paired ProveKit/gnark revision generated and verified a real Groth16 wrapper for the small square circuit. The local CLI and HTTP service returned wrappers that were verified independently. A second independently randomized inner proof worked with the same pinned wrapper key. Thirteen boundary checks passed.
- The initial Mavros frozen-state-only fallback variant passed 44 checks, including each of the 28 public-field mutations. This earlier variant excludes creation evidence and is not the complete statement.

All 42 fallback recovery checks passed, including normal, ancestor and near-limit positive fixtures, ten invalid-evidence categories, all 28 claim mutations, and registry assembly. Five consecutive desktop CPU WASM recovery runs also passed. These measurements precede the matched recursive wrapper and are summarized in `INITIAL_REPORT.md`. Passkey recovery, wrapping this exact recovery circuit, physical-device acceptance, and EVM verification remained unverified at that stage. P-256 primitive verification is not a complete WebAuthn authorization check. Raw per-command JSON and logs are not included.

## Measured costs

The host is an Apple M4 Pro with 14 logical CPUs and 51,539,607,552 bytes of installed RAM, macOS 15.7.4 arm64, and Chrome 157.0.8103.52. All proofs use CPU execution. Native CLI timings include artifact decoding, witness generation, proving, and proof serialization unless a stage is named. Peak RSS is the OS child-process high-water mark, not total browser-page memory. Decimal MB/GB are used below.

| One occupied note, fallback with creation evidence | Result |
| --- | ---: |
| R1CS constraints / real witnesses | 620,181 / 811,574 |
| Prepare, including Noir compile and key serialization | 37.52 s |
| Native CLI proving / verification | 3.163 s / 0.431 s |
| Native proving / verification peak RSS | 1.470 GB / 0.678 GB |
| Compressed prover / verifier artifacts | 6,882,805 / 8,031,266 bytes |
| Proof JSON | 697,366 bytes |
| Compiled capacity / occupancy | 1 / 1 |
| Public claim fields | 28, including 20 nullifier slots |
| Desktop CPU WASM total, five consecutive runs | 14.14–14.47 s |
| CPU WASM witness / proving / verification | 1.22–1.26 s / 9.30–9.39 s / 1.125–1.136 s |
| CPU WASM key decoding | 1.80–2.15 s |

The browser run also rejected changed public inputs, malformed proofs, and truncated proofs. The native verifier accepted the saved browser recovery proof. The total includes those negative checks. It uses one Rayon worker and terminates each proof worker before the next run. It establishes desktop fallback proving feasibility; it does not establish mobile RAM acceptance or an end-to-end wrapped recovery.

The full evidence bounds remain 64 note hashes, 64 nullifiers, eight withdrawal messages, 64 private logs of up to 16 fields, and a depth-13 transaction path. Archive, note, nullifier, and registration tree heights are unchanged. This is a fallback variant; it does not establish coverage of every accepted owner-authorization mode. Capacities five and 20 were deferred. The production BB circuit and its capacity 20 remain unchanged.

| Small-proof delegated wrapper | Result |
| --- | ---: |
| Recursive gnark R1CS constraints | 8,968,881 |
| Development setup run, including compile/prove/verify | 793.91 s (13.23 min) |
| Peak RSS of that server process | 21,387,739,136 bytes (21.39 GB) |
| Groth16 proving key / verifying key | 3,115,491,891 / 528 bytes |
| Logged constraint solving / Groth16 proving | 5.813 s / 18.064 s |
| Logged final Groth16 verification | 1.525 ms |
| Saved-key CLI request, including key loading and compilation | 227.48 s |
| Saved-key CLI peak RSS | 21,287,583,744 bytes (21.29 GB) |
| HTTP request / response | 1,500,984 / 371 bytes |
| HTTP round trip with a second inner proof | 227.48 s |
| Serialized compressed Groth16 proof | 196 bytes |

**The 21 GB figure is server-side wrapper production, not final proof verification or client ProveKit proving.** Reusing saved keys did not remove that peak. The current adapter starts a Go process, reloads keys, and recompiles for each job. It does not benchmark a resident warmed prover. The original setup run used 5,229.57 user CPU seconds; the saved-key CLI run used 1,996.97 user CPU seconds. Key-load time and per-phase RAM were not isolated. Service concurrency was one; scaling concurrency was not measured. No Solidity gas or calldata benchmark was run.

The scale is consistent with an [upstream recursive-verifier example](https://github.com/worldfnd/provekit/pull/129) that reports 9,186,361 constraints and 23–36 seconds of Groth16 proving. It does not report memory. This is a measurement of a specific implementation, not a lower bound. The [upstream V1 benchmark campaign](https://github.com/worldfnd/provekit/tree/420e99bc2a75474e514f6076e5d49dcbac746d29/benchmarks/v1) concerns client proving and is not a recursive-wrapper memory benchmark.

## Library versus Mavros

The [Ethproofs source](https://github.com/privacy-ethereum/csp-benchmarks/tree/3963a924f3c6e07ba7dab8f330c32eb441fb9f21/provekit/circuits/ecdsa_p256) uses `zkpassport/noir-ecdsa`, `noir_bigcurve`, and `noir-bignum`. Those libraries constrain ECDSA in Noir, avoiding an unsupported ACIR ECDSA black box. Mavros replaces cryptographic operations before its separate R1CS lowering. Merely compiling through the regular Noir frontend does not add a missing backend implementation for a black-box opcode.

| Native primitive, same main backend and hiding configuration | R1CS constraints | Median CLI prove, five runs | Median verify | Maximum proving RSS |
| --- | ---: | ---: | ---: | ---: |
| Library P-256 | 143,461 | 0.772 s | 0.258 s | 423 MB |
| Mavros P-256 | 342,244 | 0.604 s | 0.296 s | 624 MB |
| Library secp256k1 | 143,435 | 0.726 s | 0.259 s | 414 MB |
| Mavros secp256k1 | 342,244 | 0.596 s | 0.299 s | 617 MB |

Mavros was slightly faster to prove these primitives. The library route used less memory and has a working browser binding at the tested pin. This supports using the library route for the next recovery iteration. It does not establish a universal winner. R1CS counts do not equal BB gates, and these primitive measurements are not complete recovery costs. Both routes enforce low-S signatures; OpenSSL controls also verified the corresponding high-S signatures, which the circuits rejected.

For library P-256, desktop CPU WASM used one Rayon worker. Five runs took 4.45–4.80 seconds in total, including local negative checks. Witness generation took 0.71–0.86 seconds, proving 3.20–3.32 seconds, local verification 0.151–0.156 seconds, and key decoding 0.301–0.370 seconds. Later runs used the same-page HTTP cache with a new worker. This was localhost loading, not a cold WAN benchmark. No attributable browser process-memory measurement was obtained.

## Delegation, snapshots, and trust

The [documented EVM path](https://docs-provekit-org-world-foundation.vercel.app/concepts/what-is-provekit/#whats-in-the-box) is an inner ProveKit proof followed by a Go/gnark Groth16 wrapper. The service requires only `circuit_id`, `public_claim`, and `proof`. Circuit matrices, inner key, protocol parameters, public-input count, and outer keys come from pinned local artifacts. Unknown fields, caller artifact URLs, changed claims, and unknown circuits are rejected. The outer public input is a constrained commitment to the inner public inputs. The client recomputes this commitment and verifies the response against its pinned wrapper key. No service signature or TEE key authorizes a proof.

The HTTP checks reject explicit witness fields and keep a private-data canary out of responses. Logs contain operation times, status, and byte counts, not request contents. Public claims, proof sizes, circuit choices, timing, and network metadata remain visible. The proof system's hiding property, not log redaction, protects evidence inside the proof. Configuration selection was inspected and tested; this is not an independent zero-knowledge or soundness audit.

The snapshot service can host the wrapping API, with separate workers and resource limits for the expensive jobs. Public snapshot delivery must remain usable when the wrapper is busy. Users must be able to select another compatible wrapper, or run it themselves, with the same published keys and protocol. Durable copies of snapshots, paths, evidence, source, toolchains, and setup artifacts are required for recovery after the original operator stops. Private evidence stays in the wallet or a user-controlled encrypted backup; the snapshot endpoint serves public data. Continuous operation by one named team is not a validity requirement, but data and compute availability remain liveness requirements. This spike wraps one proof; multi-proof aggregation was not implemented.

The trust surface includes shared recovery encodings and logic, Noir frontend/compiler components and libraries, and ACVM witness machinery. Mavros has a separate lowering and VM, but it also uses Noir components and arithmetic libraries. The new recovery variant ports the existing Go/enclave statement; it is not an independently designed specification. BB and ProveKit have distinct lowering/proving/verifying implementations. The recursive verifier, Groth16 setup, key binding, public-claim commitment, snapshot selection, and eventual Solidity integration add assumptions. A shared underconstraint can survive both proofs. No quantified security gain is claimed.

## Validation

The final repository format check and focused `./bootstrap.sh lint experiments` passed. Python syntax checks, shell syntax checks, Go formatting, pinned-library checks, actual circuit/proof tests, and browser checks passed. The inventory checks the prior experiment's 100 files without regenerating them. The first format attempts found a worker formatting issue and a sandbox cache-lock failure; both were resolved and the check passed. No PR was opened and all spike changes remain uncommitted on the dedicated branch.

## Limits and next work

The working recovery proof uses main `a1354df0`; the working wrapper uses the older paired revision `98cc5cf1`. Current main disables recursive export for its newer commitment protocol. The initial v1 pin has incompatible Rust/Go transcripts and a browser/native disagreement. These failures remain reproducible. **Connecting the exact recovery proof to the outer verifier is the next integration gate.** Do not combine measurements from incompatible revisions into an end-to-end latency claim.

Next, align that hiding proof and recursive verifier, add full passkey authorization, test both variants through the same wrapper, and profile a resident server with separate key-load/compile/prove measurements. Review all creation predicates and library hints, extend adversarial and encoding vectors, then test five consecutive runs on physical iPhone 13/Safari and Pixel 6/Chrome with attributable process memory. The less-than-1,000,000,000-byte and five-minute mobile targets remain unverified. Native memory is already above 1 GB for the augmented fallback circuit; allocator or WASM memory alone cannot decide browser acceptance.

The prior complete gnark circuit had 1,606,521 constraints, a roughly 341 MB key, and a 153 MB constraint-system artifact. It worked natively; desktop Go/WASM timed out during key decoding. The new fallback variant has a different authorization scope and implementation. These are not directly comparable lower bounds.

Deposit refunds and other outflows remain separate. Preserve the prior BB measurements: frozen deposits 242,072 gates/12 public inputs; unprocessed deposits 121,165 gates/10 inputs. They still need their statement ports, evidence and snapshot rules, authorization, and replay handling. Production timeout activation/finality, artifact availability, setup ceremony/governance, payment integration, and audit remain outside this spike. No production deployment occurred.
