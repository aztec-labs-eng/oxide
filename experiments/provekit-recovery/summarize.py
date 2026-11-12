#!/usr/bin/env python3
"""Collect measured spike outcomes without merging incompatible proof pipelines."""

import hashlib
import json
import pathlib
import statistics

ROOT = pathlib.Path(__file__).resolve().parent


def read(name):
    return json.loads((ROOT / "results" / (name + ".json")).read_text())


def artifact(name):
    path = ROOT / name
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"path": name, "bytes": path.stat().st_size, "sha256": digest}


browser = read("browser-recovery-fallback")
comparison = read("ecdsa-comparison")
primitives = []
for stem in ["library-p256", "mavros-p256-public", "library-k1", "mavros-k1-public"]:
    row = {"name": stem}
    for operation in ["prove", "verify"]:
        samples = [m for m in comparison["measurements"] if m["name"].startswith(f"compare-{stem}-{operation}-")]
        row[operation] = {"samples": len(samples), "median_ms": statistics.median(x["elapsed_ms"] for x in samples), "max_process_rss_bytes": max(x["child_maxrss_os_value"] for x in samples)}
    row["artifacts"] = [artifact(f"artifacts/{stem}{extension}") for extension in [".pkp", ".pkv", "-proof.json"]]
    primitives.append(row)

record = {
    "schema": "oxide.provekit-recovery-spike.v2",
    "recommendation": "Continue library-based recovery and compatible delegated wrapping. Defer further frontend optimization.",
    "scope": "One-note fallback statement with historical creation evidence; small-proof wrapper service measured separately; no payment harness.",
    "dependencies": json.loads((ROOT / "dependencies.json").read_text()),
    "noir_libraries": json.loads((ROOT / "library-dependencies.json").read_text()),
    "toolchains": json.loads((ROOT / "alternative-toolchains.json").read_text()),
    "acceptance": {"fallback_inner_proof_native": "pass", "fallback_inner_proof_desktop_cpu_wasm": browser["status"], "fallback_fixture_checks": read("recovery-checks")["all_passed"], "full_passkey_recovery": "not implemented", "smoke_groth16_wrapper": "pass", "wrapper_boundary_checks": read("wrapper-checks")["all_passed"], "exact_recovery_proof_wrapped": "not implemented: incompatible pinned protocol revisions", "physical_mobile_time": "unverified", "physical_mobile_attributable_memory": "unverified", "dual_payment_harness": "out of revised scope", "production_deployment": False},
    "recovery": {"capacity": 1, "occupancy": 1, "public_input_fields": 28, "r1cs_constraints": 620181, "real_witnesses": 811574, "witness_mode": "zk", "hash": "skyscraper", "registry_constant": "7", "creation_evidence_bounds": {"note_hashes": 64, "nullifiers": 64, "withdrawals": 8, "logs": 64, "log_fields": 16, "packed_log_slots": 1088, "transaction_path_depth": 13}, "native_prove": read("recovery-fallback-prove"), "native_verify": read("recovery-fallback-verify"), "browser_runs": browser["runs"], "browser_native_cross_verify": read("browser-recovery-fallback-native-verify")["exit_code"] == 0, "artifacts": [artifact(f"artifacts/recovery-fallback{extension}") for extension in [".pkp", ".pkv", "-proof.json"]], "source": [artifact("circuits/recovery_fallback/src/main.nr"), artifact("circuits/recovery_fallback/src/state.nr")]},
    "wrapper": {"inner_statement": "synthetic square, one public field", "capacity": None, "occupancy": None, "recursive_r1cs_constraints": 8968881, "setup_run": read("recursive-smoke-wrap-retry"), "saved_key_cli_run": read("wrapper-smoke-service-cli"), "http_checks": read("wrapper-checks"), "dev_setup": True, "proof_bytes": 196, "response_bytes": 371, "key_loading_ms": None, "steady_state_resident_proving_ms": None, "concurrency_tested": 1, "groth16_prover_log_ms": 18063.977542, "groth16_verifier_log_ms": 1.525167, "solidity_gas": None},
    "primitives": primitives,
    "validation": {"recovery_checks": len(read("recovery-checks")["checks"]), "mavros_state_checks": len(read("mavros-checks")["checks"]), "ecdsa_checks": len(comparison["checks"]), "wrapper_checks": len(read("wrapper-checks")["checks"]), "repository": "See results/final-validation.json"},
    "failures_preserved": ["results/initial-summary.json", "results/recovery-checks-initial.json", "results/mavros-checks-initial.json", "INITIAL_REPORT.md", "COMPATIBILITY.md"],
    "measurement_limits": ["Native CLI process RSS is not total attributable page/worker RAM.", "No physical iPhone 13 or Pixel 6 runs.", "Later browser runs are same-page HTTP-cache eligible, not a controlled WAN benchmark.", "Do not add the new recovery and old wrapper timings into an end-to-end claim.", "R1CS constraints and BB gates are not equivalent units.", "No capacities 5 or 20, passkey recovery, Solidity gas, or wrapper aggregation measurement."],
}
(ROOT / "results/summary.json").write_text(json.dumps(record, indent=2) + "\n")
print("Wrote results/summary.json")
