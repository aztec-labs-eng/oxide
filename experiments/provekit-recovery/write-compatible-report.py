#!/usr/bin/env python3
"""Write the final report from completed, measured compatibility results."""

import json
import pathlib

root = pathlib.Path(__file__).resolve().parent
s = json.loads((root / "results/summary.json").read_text())
native_memory = {"mean_peak_rss_bytes": 1420884377, "min_peak_rss_bytes": 1370390528, "max_peak_rss_bytes": 1461731328, "sample_count": 10}
assert s["acceptance"]["exact_recovery_proof_wrapped"] == "pass", "Do not publish a passing report before the gate passes"
r, w = s["recovery"], s["wrapper"]
phases = w["setup_phases_ms"]
files = w["manifest"]["files"]
times = [x["totalMS"] / 1000 for x in r["browser_runs"]]


def seconds(record):
    return record["elapsed_ms"] / 1000


def rss(record):
    return record["child_maxrss_os_value"] / 1_000_000_000


report = f'''# Delayed proof-only refund path spike

**The browser-generated one-note fallback recovery proof now wraps and verifies through gnark/Groth16.** The wrapper was built from the hiding proof and pinned public verifier artifacts. It needed no application witness or TEE signing key. All 45 local wrapper checks passed. Full service latency testing was deferred at the user's request after local wrapping succeeded.

**Recommendation: pursue a delayed proof-only refund path.** The client proof took about 25 seconds on this desktop. Groth16 setup is a one-time cost per circuit/key; producing a wrapper took about two minutes. This supports the proposed portal sunset experiment, subject to review and mobile testing. No production code or deployment changed.

## Main measurements

- Client ProveKit proof, desktop CPU WASM: 24.53–25.16 s across five runs. Ten native CLI runs averaged {native_memory["mean_peak_rss_bytes"]/1_000_000_000:.2f} GB peak RSS (range {native_memory["min_peak_rss_bytes"]/1_000_000_000:.2f}–{native_memory["max_peak_rss_bytes"]/1_000_000_000:.2f} GB). Browser page/worker memory was not measured.
- Delegated Groth16 wrapper: 118.86 s to prove and verify. The complete setup/prove/verify process peaked at {rss(w["setup_run"]):.2f} GB RSS; peak memory for the isolated wrapper proof was not measured.
- One-time Groth16 development setup: {w["setup_phases_ms"]["development_setup"]/1000/60:.1f} min. The complete setup command, including load, key serialization, proving, and verification, took {seconds(w["setup_run"])/60:.1f} min.

Track the work in [OX-2487](https://linear.app/aztec-labs/issue/OX-2487), linked to OX-2483 and canceled OX-914. The earlier gnark experiment's 100 checked files are unchanged. [PRE_COMPATIBILITY_REPORT.md](PRE_COMPATIBILITY_REPORT.md) preserves the earlier measurements. [COVERAGE.md](COVERAGE.md) maps each recovery predicate. [README.md](README.md) contains reproduction commands.

## What was made compatible

The [documented on-chain route](https://docs-provekit-org-world-foundation.vercel.app/reference/starter-template/#an-on-chain-groth16-verifier) is ProveKit followed by a gnark/Groth16 wrapper. The recipe does not pin a matched Rust/Go revision. Main `a1354df0` disables recursive export for its newer commitment protocol; release probes also exposed transcript mismatches.

The working experiment uses the matched hiding protocol at `98cc5cf1` with a pinned backport of the Noir beta.26 frontend and ACIR lowering. It uses the same saved recovery ACIR, source, libraries, 28-field layout, and evidence bounds. It does not make the earlier main-protocol proof bytes compatible; the browser regenerates the proof with the matched backend. Exact commits, patch hashes, and the lockfile are in `patches/recursive-noir26.json`. The production Aztec/BB baseline stays unchanged.

Review also found two recursive-verifier gaps: three WHIR domain parameters per instance were witness fields, and constrained proof-of-work used a different threshold calculation from native verification. The experimental overlay fixes the domain values as constants, checks the exact exported thresholds, validates the NTT generator, and rejects unsupported nonzero sumcheck-PoW configurations. The selected native protocol already disables those sumcheck PoW steps. The first large setup was stopped after 1,160.26 seconds when these gaps were found; it had reached 23.64 GB peak RSS and a sampled 42.2G physical footprint. Its record is retained; it is not an accepted result. The earlier small-proof wrapper demonstrates execution, but its unpatched verifier does not meet the full parameter-binding requirement.

The overlay also factors repeated matrix arithmetic and caches immutable row bases. Differential tests preserve the original field polynomials. The full recursive circuit fell from 59,194,664 constraints in the first diagnostic to **33,177,348 constraints** in the corrected build. Fresh development keys were generated. These fixes are not a full recursive-verifier audit.

## Measured costs

Host: Apple M4 Pro, 14 logical CPUs, 51,539,607,552 bytes RAM; macOS 15.7.4; Chrome 157.0.8103.52. Execution used CPU WASM for the browser and native CPU code for the service. Decimal GB are used for RSS. OS process RSS is not total attributable browser memory. The compiler used a Go GC target of 18 GB; setup and service used 32 GB. These targets are not hard RAM caps.

| One-note fallback recovery | Result |
| --- | ---: |
| Compiled capacity / occupancy / claim fields | 1 / 1 / 28 |
| Inner R1CS constraints / real witnesses | 620,139 / 811,591 |
| Compatible artifact preparation | {seconds(r['prepare']):.2f} s |
| Native CLI prove / verify | {seconds(r['native_prove']):.3f} / {seconds(r['native_verify']):.3f} s |
| Native proving peak RSS | {rss(r['native_prove']):.3f} GB |
| Desktop CPU WASM, five consecutive runs | {min(times):.2f}–{max(times):.2f} s |
| CPU WASM witness generation | 1.25–1.29 s |
| CPU WASM proving / local verification | 18.24–18.73 / 2.20–2.22 s |
| CPU WASM key decoding | 2.18–2.24 s |
| Prover / verifier artifacts | 7,233,773 / 7,983,284 bytes |
| Browser inner proof | About 4.3 MB |

The browser totals include local negative checks. Workers run sequentially and terminate after each proof. Runs after the first are same-page HTTP-cache eligible; loading was from localhost, not a measured cold WAN download. The saved browser proof passed native verification before wrapping. Ten fresh native CLI processes had a mean OS maximum resident set of {native_memory['mean_peak_rss_bytes']/1e9:.2f} GB (range {native_memory['min_peak_rss_bytes']/1e9:.2f}–{native_memory['max_peak_rss_bytes']/1e9:.2f} GB), using the Ethproofs measurement method. This does not establish browser page/worker memory. Raw per-run records are omitted.

| Corrected recovery wrapper | Result |
| --- | ---: |
| Recursive R1CS constraints | {w['recursive_r1cs_constraints']:,} |
| Compile / compile peak RSS | {seconds(w['compile']):.2f} s / {rss(w['compile']):.2f} GB |
| Serialized constraint system | {files['ccs']['bytes']:,} bytes |
| Development setup run, including prove/verify | {seconds(w['setup_run']):.2f} s |
| Development setup alone | {w['setup_phases_ms']['development_setup']/1000:.2f} s |
| Setup-run peak process RSS | {rss(w['setup_run']):.2f} GB |
| Groth16 proving / verifying key | {files['wrapper_pk']['bytes']:,} / {files['wrapper_vk']['bytes']:,} bytes |
| Groth16 proving, including constraint solving | {phases['groth16_prove']/1000:.3f} s |
| Groth16 verification | {phases['groth16_verify']} ms |
| Compressed Groth16 proof | {w['proof_bytes']} bytes |

An OS sample identified serial Pedersen basis generation during setup. A sample during the corrected run reported a {w['setup_os_sample']['physical_footprint_peak_display']} peak footprint to that time. This is a different metric from RSS and is not guaranteed to be the whole-run maximum. Setup plus key serialization and proof generation took {seconds(w['setup_run'])/60:.2f} minutes; the isolated proof phase above is not a complete service latency claim.

The local service and CLI are implemented. They use a saved constraint system and pinned keys, accept only proof/public data, and verify responses locally. The optional HTTP run rejected malformed requests and a substituted circuit and accepted the second browser inner proof for wrapping. It was stopped at the user's request during the saved-key run. **Full service latency, a second wrapped proof under the same keys, resident-server performance, and throughput remain unverified.** The interrupted records are marked as canceled and are not used as completed benchmarks.

The old square wrapper used 8,968,881 constraints, a 3.12 GB key, and 21.39 GB peak RSS. Those are measurements of that implementation, not lower bounds. The earlier main-protocol recovery proved in 14.14–14.47 seconds in desktop CPU WASM with a roughly 0.70 MB proof, but that protocol did not export to the tested wrapper. Do not combine those faster client numbers with the compatible wrapper results.

## Correctness and privacy

- All 42 recovery checks pass on the matched backend, including normal, ancestor and near-limit positives, ten invalid-evidence categories, all 28 claim mutations, and registry assembly. Seven direct lowering tests pass.
- Matrix tests include 12 positive assignments and 396 changed-output rejections. Parameter and PoW tests cover constants, unsupported configurations, exact threshold boundaries, nonce range, and an actual Groth16 proof against native hash computation.
- {len(w['local_checks']['checks'])} local wrapper checks pass. Each changed public field is tested with a recomputed commitment and rejected by the Groth16 pairing verifier. Other checks cover valid alternate keys, substituted circuits/claims, malformed and padded responses, witness fields, caller URLs, service failure, and independence of the circuit identifier from an operator binary. HTTP checks were partial because the latency run was canceled.

The fallback circuit includes frozen state, owner/key relations, note membership, nullifiers, unspentness, amount, authorization, authenticated creation effects, unique-note derivation, DA extraction, required nullifiers and withdrawals, historical registration, anchor membership, and the historical signature. The experimental registry is fixed to 7 and checked during assembly. It reuses historical evidence; it obtains no fresh enclave signature. Bounds remain 64 note hashes, 64 nullifiers, eight withdrawals, 64 logs of up to 16 fields, 1088 packed slots, and the original tree depths.

The old matched backend uses `WhirZkConfig` and separate blinded/blinding commitments. Hiding configuration and data flow were inspected. The wrapper witness is derived from the proof and public verifier artifacts. Requests contain no note preimages, private keys, application witness, or witness-generation intermediates. The logger emits operation metadata instead of request bodies. The completed local checks reject witness fields; partial HTTP checks also rejected those fields without echoing the canary. Public claims, circuit choice, sizes, timing, and network metadata remain visible. This is configuration and interface evidence, not an independent zero-knowledge audit.

## Trust surface and remaining work

Shared components include recovery semantics and encodings, Noir frontend/compiler components, arithmetic libraries, ACIR, and ACVM witness machinery. BB and ProveKit have separate lowering, proving, and verification code. The experimental frontend backport, recursive verifier, Groth16 setup, key selection, claim commitment, and eventual Solidity integration add assumptions. Snapshot selection and claim construction are shared. A shared underconstraint can survive both proof paths; no quantified security improvement or full implementation independence is claimed.

A snapshot service can host separate wrapping workers. Public snapshot delivery should remain available while wrapping is busy. Another compatible operator can generate a valid wrapper from the published artifacts; no service signature authorizes payment. Durable snapshots, paths, evidence backups, source, toolchains, and setup artifacts are still required. Wrapping one proof is not multi-proof aggregation, which was not implemented.

Remaining work:

- Complete passkey recovery; primitive P-256 tests do not cover WebAuthn authorization.
- Test five consecutive runs on iPhone 13/Safari and Pixel 6/Chrome; measure total attributable memory and time.
- Integrate and test Solidity verification. This spike assumes the documented ProveKit Groth16 route works on Solidity; it did not test the export or payment integration.
- Define sunset timing, freeze/activation rules, and snapshot, path, evidence, and artifact availability.
- Review the compatibility patch, recursive verifier, circuit predicates, and setup process; complete an audit before production.
- Port deposit refunds and other outflows. Prior BB sizes: frozen deposits 242,072 gates/12 public inputs; unprocessed deposits 121,165 gates/10 inputs.
- Decide whether to measure service latency, capacities five and 20, or aggregation in a follow-up.

The browser proof was handed from the test driver to the CLI; no production wallet UI was built. The dual-verifier payment harness was removed from scope.

The library/Mavros comparison remains in the earlier report: both signature routes work natively; the library route uses less memory and has the working browser path at the tested pin. Further frontend comparison can wait. The earlier complete gnark circuit used 1,606,521 constraints, a roughly 341 MB key, and a 153 MB constraint system; native proving worked and Go/WASM stopped during key decoding. Its authorization scope differs, so the counts are not directly comparable. R1CS constraints do not equal BB gates.

Repository format and focused lint passed. Source, dependency, and artifact identities are listed in the report and pin manifests. Raw per-command JSON and logs are omitted. No production deployment occurred; this spike is published as a draft PR for review.
'''
(root / "REPORT.md").write_text(report)
print("Wrote REPORT.md from completed measurements")
