#!/usr/bin/env python3
"""Collect the matched recovery pipeline while retaining earlier measurements."""

import base64
import hashlib
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent


def read(name):
    return json.loads((ROOT / name).read_text())


def result(name):
    return read(f"results/{name}.json")


def artifact(name):
    path = ROOT / name
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"path": name, "bytes": path.stat().st_size, "sha256": digest}


record = read("results/pre-compatibility-summary.json")
record["schema"] = "oxide.provekit-recovery-spike.v3"
record["previous_pipeline"] = {"recovery": record.pop("recovery"), "wrapper": record.pop("wrapper")}
record["previous_pipeline"]["limitations"] = "The main-protocol recovery proof and square wrapper use incompatible protocols. The historical unpatched square wrapper has the domain-parameter and PoW gaps described in COMPATIBILITY.md; its measurements establish execution only."
record["scope"] = "Matched one-note fallback recovery with full bounded creation evidence, desktop CPU WASM, and delegated Groth16 wrapping. No payment harness."
record["recommendation"] = "Continue a bounded prototype with delegated wrapping. Review the compatibility patch and recursive verifier before production. Mobile acceptance remains unverified."
record["compatible_dependencies"] = read("patches/recursive-noir26.json")
browser = result("browser-recovery-compatible")
checks = result("compatible-recovery-checks")
local = result("recovery-wrapper-checks-local")
http = result("recovery-wrapper-checks-http")
setup = result("recovery-compatible-groth16-setup")
manifest = read("artifacts/wrapper-recovery-manifest.json")
response = read("artifacts/recovery-compatible-response.json")
record["recovery"] = dict(record["previous_pipeline"]["recovery"], r1cs_constraints=620139, real_witnesses=811591, witness_mode="paired WhirZkConfig", native_prove=result("recovery-compatible-prove"), native_verify=result("recovery-compatible-verify"), prepare=result("recovery-compatible-prepare"), browser_runs=browser["runs"], browser_native_cross_verify=result("recovery-compatible-browser-native-verify")["exit_code"] == 0, artifacts=[artifact(f"artifacts/recovery-compatible{x}") for x in [".pkp", ".pkv", "-proof.json"]] + [artifact("artifacts/browser-recovery-compatible-proof.json")])
record["wrapper"] = {"inner_statement": "same one-note fallback recovery with full bounded creation evidence", "capacity": 1, "occupancy": 1, "public_claim_fields": 28, "outer_public_fields": 1, "recursive_r1cs_constraints": 33177348, "original_recursive_r1cs_constraints": 59194664, "compile": result("recovery-compatible-wrapper-compile"), "setup_run": setup, "matrix_differential_tests": result("recovery-compatible-matrix-tests"), "binding_tests": result("recovery-compatible-binding-tests"), "local_checks": local, "http_checks": http, "dev_setup": True, "proof_bytes": len(base64.b64decode(response["proof"])), "response_bytes": (ROOT / "artifacts/recovery-compatible-response.json").stat().st_size, "manifest": manifest, "concurrency_tested": 1, "queue_policy": "No queue; 503 while busy", "solidity_gas": None}
server_log = ROOT / "results/wrapper-recovery-server.log"
server_lines = server_log.read_text().splitlines() if server_log.exists() else []
operations = []
for line in server_lines:
    try:
        value = json.loads(line)
    except (ValueError, TypeError):
        continue
    if "operation" in value or "status" in value:
        operations.append(value)
setup_log = (ROOT / "results/recovery-compatible-groth16-setup.log").read_text()
record["wrapper"]["setup_phases_ms"] = {name: int(value) for name, value in re.findall(r"^OXIDE_PHASE ([a-z0-9_]+) ([0-9]+)$", setup_log, re.MULTILINE)}
record["wrapper"]["server_operations"] = operations
record["wrapper"]["cancelled_service_run"] = result("wrapper-recovery-server")
sample = (ROOT / "results/recovery-compatible-setup-sample.txt").read_text()
record["wrapper"]["stopped_candidate_os_sample"] = {"path": "results/recovery-compatible-setup-sample.txt", "physical_footprint_peak_display": re.search(r"Physical footprint \(peak\):\s+([^\n]+)", sample)[1], "scope": "Stopped, unbound candidate; peak to sample time, not a whole-run maximum; macOS display units retained"}
bound_sample = (ROOT / "results/recovery-compatible-bound-setup-later-sample.txt").read_text()
record["wrapper"]["setup_os_sample"] = {"path": "results/recovery-compatible-bound-setup-later-sample.txt", "physical_footprint_peak_display": re.search(r"Physical footprint \(peak\):\s+([^\n]+)", bound_sample)[1], "scope": "Corrected setup; peak to sample time, not guaranteed whole-run maximum; macOS display units retained"}
record["acceptance"].update({"fallback_inner_proof_desktop_cpu_wasm": browser["status"], "fallback_fixture_checks": checks["all_passed"], "exact_recovery_proof_wrapped": "pass" if setup["exit_code"] == 0 and local["all_passed"] else "fail", "wrapper_boundary_checks": local["all_passed"], "full_service_latency": "deferred at user request"})
record["acceptance"]["smoke_groth16_wrapper"] = "historical execution pass; unpatched verifier has known parameter-binding and PoW gaps"
record["validation"].update({"compatible_recovery_checks": len(checks["checks"]), "compatible_lowering_tests": 7, "matrix_positive_assignments": 12, "matrix_changed_output_rejections": 396, "recovery_wrapper_local_checks": len(local["checks"]), "recovery_wrapper_http_partial_checks": len(http["checks"])})
record["validation"]["repository"] = "See results/compatible-final-validation.json; results/final-validation.json preserves the earlier checks."
record["measurement_limits"] = [x for x in record["measurement_limits"] if not x.startswith("Do not add")]
record["measurement_limits"] += ["The compatible browser proof and wrapper use one protocol. Previous main-protocol and smoke-wrapper measurements remain separate.", "Development setup ran alongside documentation and small validation commands on a shared desktop. One extra browser service fixture ran during key serialization; the five primary browser runs preceded setup.", "Runtime GOMEMLIMIT is a Go GC target, not an OS RAM cap.", "The browser proof was transferred from the test driver to the local CLI; a production wallet UI was not built.", "The optional HTTP latency run was stopped at the user request after the required wrapping and 45 local checks had passed. No completed service latency or second-proof key-reuse result is claimed."]
record["failures_preserved"] += ["results/recovery-recursive-compile-initial.json", "results/recovery-recursive-compile-ownership.json", "results/recovery-recursive-prepare-current-acir.json", "results/recovery-compatible-recursive-check.json", "results/recovery-compatible-unbound-setup.json"]
(ROOT / "results/summary.json").write_text(json.dumps(record, indent=2) + "\n")
print("Wrote matched-pipeline results/summary.json")
